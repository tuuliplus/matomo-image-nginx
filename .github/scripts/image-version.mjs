import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import preset from 'conventional-changelog-conventionalcommits';
import { CommitParser } from 'conventional-commits-parser';
import { stableVersion } from '../../image/resolve-version.mjs';

// Version-affecting paths; keep in sync with .github/scripts/image-changes.sh.
const imagePaths = ['Dockerfile', '.dockerignore', 'LICENSE', 'image/'];
const parser = new CommitParser((await preset()).parser);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function imageChanged(base, head) {
  const result = spawnSync('git', ['diff', '--quiet', base, head, '--', ...imagePaths]);
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error('Could not compare image changes');
  return result.status === 1;
}

export function changeType(message) {
  const parsed = parser.parse(message);
  if (!message.split('\n')[0].trim() || !parsed.type || !parsed.subject?.trim()) {
    throw new Error('Expected a Conventional Commit message');
  }
  if (parsed.notes.length) return 'breaking';
  return parsed.type.toLowerCase() === 'feat' ? 'minor' : 'patch';
}

export function nextVersion(version, type) {
  let [major, minor, patch] = stableVersion(version);
  if (type === 'breaking' && major > 0n) {
    major++;
    minor = 0n;
    patch = 0n;
  } else if (type === 'breaking' || type === 'minor') {
    minor++;
    patch = 0n;
  } else if (type === 'patch') {
    patch++;
  } else {
    throw new Error(`Unknown release type: ${type}`);
  }
  return `${major}.${minor}.${patch}`;
}

export function resolveImageVersion(head) {
  const history = git('rev-list', '--first-parent', head).split('\n');
  // The newest reserved version is the single source of truth; without one,
  // the first release is 0.1.0 itself.
  let version = null;
  let releaseIndex = history.length;
  for (const tag of git('tag', '--list', 'image-v*').split('\n').filter(Boolean)) {
    const match = /^image-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(tag);
    if (!match) throw new Error(`Invalid image release tag: ${tag}`);
    const commit = git('rev-parse', `${tag}^{commit}`);
    const index = history.indexOf(commit);
    if (index < 0) continue;
    if (index < releaseIndex) {
      releaseIndex = index;
      version = match[1];
    } else if (index === releaseIndex) {
      throw new Error(`Multiple image release versions at ${commit}`);
    }
  }
  if (version === null) {
    // Without a reserved version, the first release is 0.1.0 itself. Commit
    // messages are not checked: the version needs no bump from them, and
    // history at or before the first tag is never scanned again afterwards.
    return '0.1.0';
  }
  let bump = null;
  for (const { type } of imageCommits(history.slice(0, releaseIndex))) {
    if (type === 'breaking' || (type === 'minor' && bump !== 'breaking') || !bump) bump = type;
  }
  return bump ? nextVersion(version, bump) : version;
}

// List the image-changing commits that the given main commits (newest first)
// brought in, oldest first. Only these commits decide the version bump and
// appear in release notes.
function imageCommits(mainCommits) {
  const result = [];
  for (const commit of [...mainCommits].reverse()) {
    const parents = git('rev-list', '--parents', '-n', '1', commit).split(/\s+/).slice(1);
    // A merge commit records the change on main, but its "Merge pull request"
    // message is not Conventional; the branch commits it introduces are.
    const introduced = parents.length > 1
      ? git('rev-list', '--reverse', '--no-merges', `${parents[0]}..${parents[1]}`).split('\n').filter(Boolean)
      : [commit];
    for (const child of introduced) {
      if (!imageChanged(`${child}^`, child)) continue;
      const message = git('show', '-s', '--format=%B', child);
      result.push({ commit: child, message, type: changeType(message) });
    }
  }
  return result;
}

const noteGroups = [
  ['Breaking changes', ({ type }) => type === 'breaking'],
  ['Features', ({ type }) => type === 'minor'],
  ['Fixes', ({ parsed }) => parsed.type.toLowerCase() === 'fix'],
  ['Other changes', () => true],
];

// The repository's GHCR packages section, where the published image and its
// pull commands are documented.
const packagesUrl = 'https://github.com/tuuliplus/matomo-image-nginx/pkgs/container/matomo-image-nginx';
const packagesLine =
  `Check the [packages section](${packagesUrl}) for the available image tags and pull instructions.`;

// Describe the image changes since the last version that has a published
// release. A reserved version whose publication never finished has no
// release, so its changes are listed in the next release instead of being lost.
export function releaseNotes(version, releasedTags) {
  stableVersion(version);
  const tag = `image-v${version}`;
  const history = git('rev-list', '--first-parent', `${tag}^{commit}`).split('\n');
  // Earlier reserved versions in this release's history, nearest first.
  const earlier = git('tag', '--list', 'image-v*').split('\n').filter((name) => name && name !== tag)
    .map((name) => ({ name, index: history.indexOf(git('rev-parse', `${name}^{commit}`)) }))
    .filter(({ index }) => index > 0)
    .sort((a, b) => a.index - b.index);
  // Before the first GitHub release exists, start from the oldest reserved version.
  const previous = earlier.find(({ name }) => releasedTags.includes(name)) ?? earlier.at(-1);
  if (!previous) {
    return `Initial image release.\n\nThe published image and its download instructions are in the [packages section](${packagesUrl}).\n`;
  }

  const commits = imageCommits(history.slice(0, previous.index))
    .map((commit) => ({ ...commit, parsed: parser.parse(commit.message) }));
  const lines = [`Image changes since ${previous.name}.`];
  if (!commits.length) lines.push('', 'No image changes.');
  const remaining = new Set(commits);
  for (const [title, matches] of noteGroups) {
    const group = [...remaining].filter(matches);
    if (!group.length) continue;
    lines.push('', `### ${title}`, '');
    for (const commit of group) {
      remaining.delete(commit);
      const { scope, subject, notes } = commit.parsed;
      lines.push(`- ${scope ? `**${scope}:** ` : ''}${subject.trim()} (${commit.commit.slice(0, 7)})`);
      // A "!" in the type repeats the subject as the note; footers add detail.
      for (const { text } of notes) {
        if (text.trim() && text.trim() !== subject.trim()) {
          lines.push(...text.trim().split('\n').map((line) => `  ${line}`.trimEnd()));
        }
      }
    }
  }
  lines.push('', packagesLine);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'version') {
    console.log(resolveImageVersion(process.env.HEAD_SHA || 'HEAD'));
  } else if (process.argv[2] === 'check-pr') {
    // Resolve the version the same way the release does, but against the merge
    // commit the run tested. This fails on non-conventional commits that would
    // stop version selection after merging.
    resolveImageVersion(process.env.MERGE_SHA);
    console.log('All merged commits use Conventional Commit messages.');
  } else if (process.argv[2] === 'notes') {
    const released = (process.env.RELEASED_TAGS ?? '').split('\n').filter(Boolean);
    process.stdout.write(releaseNotes(process.env.IMAGE_VERSION, released));
  } else {
    throw new Error('Expected version, check-pr or notes');
  }
}
