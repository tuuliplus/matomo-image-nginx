# Releasing

This document describes how GitHub Actions validates changes, chooses image
versions, and publishes images and GitHub releases. For the published image
tags and their compatibility limits, see [Image Tags](README.md#image-tags) in
the README.

## Commit Messages and Pull Requests

The GitHub Actions workflows check pull requests, merge queue commits and `main`
pushes for relevant changes. Changes to the Dockerfile, image files, build context
rules, license, workflows, or release scripts build and test images. Changes to
image contents are versioned from [Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/)
messages on the `main` history. Pull requests are merged with merge commits,
so each change keeps its own commit message; the merge commit itself is not
examined for a version bump. Pull request titles are not checked, so write the
Conventional Commit message in the branch's commits before merging. The same
commit-history logic runs on every pull request and merge queue commit, so a
non-conventional commit fails the workflow before merging, even when the
change does not affect the image. Until the first image version is reserved
with a tag, the check passes without examining history, because the first
release is `0.1.0` regardless of commit messages. For a breaking change, use
`!` in the commit type (for example, `feat!: remove an option`) or include a
`BREAKING CHANGE:` footer. Maintainers are responsible for marking breaking changes.

After installing the project dependencies with `npm install`, a local Git hook
checks each commit message against `@commitlint/config-conventional` and limits
the title (the first line) to 72 characters. This catches messages before they
reach the pull request workflow.

Opening, reopening or pushing commits runs the relevant tests. After changing
a PR's target branch, push a new commit to test against the new base. Merge
queues automatically test the combined commit against the queue's base,
without publishing images.

Pushing or rebasing PR commits cancels obsolete runs for that PR so the new
commit does not wait for the old test matrix to finish.
Main-branch release runs remain serialized and do not cancel an active release.

## Image Versions

Since the last reserved image version, `feat:` produces a minor bump and `fix:`
or other non-breaking types, including `build:` for dependency updates, produce
a patch bump. A breaking change produces a minor bump before 1.0 and a major
bump from 1.0 onward. If several image-changing commits are awaiting release,
the strongest bump wins, counting the commits each pull request branch
introduced. Changes only to workflow, tests or documentation do not
advance the image version. A non-conventional image-changing commit on `main`
stops version selection until its history is corrected.

The newest reserved version is the source of truth for the next bump; without
any reserved version, the first release is `0.1.0`. After tests pass, the
workflow reserves each image version with a Git tag such as `image-v0.2.0`
before publishing any exact image tags. The reservation can exist even if
publication later fails; retry the workflow to finish it. If newer image
changes arrive first, they get a new version rather than reusing a partially
published one. Do not delete, move or create these tags manually: they are the
version history. Force-pushing to `main` across a reservation also disrupts
version selection.

## GitHub Releases and Change History

After publishing, the workflow creates a GitHub release for the image version,
named after its tag, such as `image-v0.2.0`. Its notes list the image-changing
commits since the previous release, grouped into breaking changes, features,
fixes and other changes; documentation, test and workflow changes are left
out, as they are from versioning. If a reserved version was never published,
or its release could not be created before a newer version was published, the
next release lists its changes instead. A release is created once per image
version: Matomo-only rebuilds keep the existing release and its notes, so the
published Matomo versions are shown by the registry tags rather than the
release. Each publishing run, including the daily check, creates the current
version's release if it is missing.

The repository does not keep a `CHANGELOG.md`. The `image-v*` tags and
Conventional Commit messages are the change history and move with the Git
repository; GitHub releases are a readable view of them. To see the changes
between two versions without GitHub, list the commits between their tags, for
example:

```sh
git log --no-merges image-v0.1.0..image-v0.2.0 -- Dockerfile .dockerignore LICENSE image/
```

## Building and Publishing Images

The daily check at 04:23 UTC and manual dispatches select the numerically newest
stable Matomo release and newest stable Matomo 5 release from upstream. The
current-release baseline is in the Dockerfile; the Matomo 5 baseline (5.14.3)
is in the release resolver. Lookup failures and invalid or older releases fail
the workflow. A new combination of Matomo and image versions is built; an
already published combination is not rebuilt or overwritten. A run with no
new combinations only checks or repairs convenience tags.

For each new combination, `linux/amd64` and `linux/arm64` are built and
integration-tested on native GitHub-hosted runners. Once **all** new
version/architecture combinations pass, the tested images are published as a
multi-platform release. The workflow serializes release runs, checks for newer
image changes before publishing, and does not rebuild after testing. When both
series have new releases, it publishes Matomo 5 first and the current release
second so the current release appears newest in GHCR.
The tested architecture images are transferred to the publishing job as
workflow artifacts, retained for one day, rather than published with temporary
tags. If a retry needs expired artifacts, rerun all jobs to recreate them.
GHCR may still show untagged architecture manifests: these are part of the
multi-platform release and must not be deleted while it is in use.

Dependabot proposes PHP base-image updates as pull requests, without
automatically merging them. Their `build:` commits give the image a patch
release when merged; retitle the commit as `feat:` or add `!` before merging if
the PHP update deserves a minor or breaking release. Dependabot's workflow and
release-tooling updates use `ci:` commits, which leave the image version
unchanged. To release an urgent fix without waiting for Matomo, merge the
relevant image change with a Conventional Commit message.

Test or example changes run against the published Matomo 5 and current-major
images without publishing replacements. The integration test still builds a
temporary derivative image to check upgrade behavior. Unrelated changes, such
as documentation edits, do not run image tests or publish images. Test-only
runs pull the public images without authentication. Third-party actions are
commit-pinned, and Dependabot proposes updates. The workflow requests package
write access for release checks and publishing, and repository write access
only for version reservations and GitHub releases.

## Repository Setup

After pushing this project:

1. In **Settings > General > Pull Requests**, enable **Allow merge commits**
   and disable squash merging and rebase merging. See GitHub's [merge commit
   settings](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/configuring-merge-commits).
2. In **Settings > Branches**, protect `main`: require a pull request and
   require **Image tests** as a status check.
   Run the workflows on a pull request first if the checks are not yet available
   to select. **Image tests** waits for version selection and every test matrix
   job, fails if required validation fails or is cancelled, and passes without
   image tests for unrelated changes. Because the Conventional Commit check
   runs in this workflow, this check also fails on pull requests and merge
   queues whose merged commits are not all Conventional Commits.
   Require this stable check, not **Check image changes** or the individual
   version/architecture checks.
   The required check runs for merge queues too. Without a merge queue, also
   require branches to be up to date before merging so checks cover the current
   target branch.
   Consider restricting bypasses so these requirements apply to maintainers too.
   See GitHub's [branch protection instructions](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/managing-a-branch-protection-rule).
3. GitHub creates `GITHUB_TOKEN` for each job; there is no existing token to
   update. The workflow already requests `packages: write` for publishing and
   `contents: write` for version reservations and GitHub releases, so a
   repository-wide write default is unnecessary. Check **Settings > Actions >
   General** and any organization policies if Actions or token permissions are
   restricted. Tag protection rules must also allow the workflow to create
   `image-v*` tags.
   See GitHub's [token permissions guide](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token).
4. Run the workflow on `main` (or let the push trigger it).
5. Verify an anonymous pull of a published combined tag, for example
   `ghcr.io/tuuliplus/matomo-image-nginx:matomo-6.0.0-image-0.1.0` if that
   combination was selected.

GitHub schedules can be delayed and are disabled after prolonged inactivity in
public repositories. Monitor workflow failures and scheduled-run activity.
The schedule is a polling mechanism, not an immediate upstream webhook.
