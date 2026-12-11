import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { changedAliases, convenienceTags, missingVersions, registryState, releaseTag } from '../.github/scripts/image-release.mjs';
import { changeType, nextVersion } from '../.github/scripts/image-version.mjs';

const script = fileURLToPath(new URL('../.github/scripts/image-changes.sh', import.meta.url));

test('PR and merge queue tests replace obsolete runs without interrupting releases', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const concurrency = workflow.split('\nconcurrency:\n')[1].split('\npermissions:\n')[0];
  const group = concurrency.match(/^  group: (.+)/m)[1];
  const cancel = concurrency.match(/\n  cancel-in-progress: \$\{\{ (.+) \}\}/)[1];
  const evaluate = (expression, github) => new Function('github', `return ${expression};`)(github);
  const run = (github) => ({
    group: group.replace(/\$\{\{ (.*?) \}\}/g, (_match, expression) => evaluate(expression, github)),
    cancel: evaluate(cancel, github),
  });
  const pr = (action, changes = {}, ref = 'refs/pull/9/merge') => ({
    event_name: 'pull_request', ref, event: { action, changes },
  });
  const opened = run(pr('opened'));
  const rebased = run(pr('synchronize'));
  assert.equal(rebased.group, opened.group);
  assert.equal(rebased.cancel, true);
  assert.notEqual(run(pr('synchronize', {}, 'refs/pull/10/merge')).group, rebased.group);
  const queue = run({ event_name: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-9', event: {} });
  assert.equal(queue.cancel, true);
  assert.notEqual(queue.group, rebased.group);
  const release = run({ event_name: 'push', ref: 'refs/heads/main', event: {} });
  assert.equal(release.cancel, false);
  assert.notEqual(release.group, rebased.group);
  assert.notEqual(release.group, queue.group);
  for (const event_name of ['schedule', 'workflow_dispatch']) {
    assert.deepEqual(run({ event_name, ref: 'refs/heads/main', event: {} }), release);
  }
});

test('image workflow tests validate PR, merge queue and release runs separately', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /pull_request:\n    types: \[opened, synchronize, reopened\]/);
  assert.match(workflow, /merge_group:\n    types: \[checks_requested\]/);

  const condition = (job) => {
    const expression = workflow.split(`\n  ${job}:\n`)[1].match(/\n    if: "([^"]+)"/)[1];
    // These job conditions use the same boolean syntax in GitHub expressions and JavaScript.
    return new Function('github', 'needs', 'cancelled', `return ${expression};`);
  };
  const version = condition('version');
  const imageTest = condition('test');
  const needs = {
    changes: { result: 'success', outputs: { test: 'true' } },
    version: { result: 'success', outputs: { has_build: 'true' } },
  };
  const active = () => false;
  for (const event_name of ['pull_request', 'merge_group', 'push', 'schedule', 'workflow_dispatch']) {
    const github = { event_name, event: {} };
    for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
      needs.changes.result = result;
      assert.equal(version(github, needs, active), result === 'success', `${event_name}: changes ${result}`);
    }
    needs.changes.result = 'success';
    assert.equal(imageTest(github, needs, active), true);
    assert.equal(version(github, needs, () => true), false);
  }
  const github = { event_name: 'pull_request', event: {} };
  needs.changes.outputs.test = 'false';
  assert.equal(version(github, needs, active), false);
  needs.changes.outputs = {};
  assert.equal(version({ event_name: 'push', event: {} }, needs, active), false);
  needs.version.result = 'failure';
  assert.equal(imageTest(github, needs, active), false);
  needs.version.result = 'skipped';
  assert.equal(imageTest(github, needs, active), false);
  needs.version.result = 'success';
  assert.equal(imageTest(github, needs, () => true), false);
  needs.version.outputs.has_build = 'false';
  assert.equal(imageTest(github, needs, active), false);
});

test('the stable image check rejects failed, cancelled or unexpectedly skipped validation', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const gate = workflow.split('\n  test-result:\n')[1].split('\n  reserve:\n')[0];
  assert.match(gate, /needs: \[changes, version, test\]\n    if: always\(\)/);
  const script = gate.split('        run: |\n')[1].split('\n  #')[0]
    .split('\n').map((line) => line.replace(/^          /, '')).join('\n');
  const run = (changes, required, version, hasBuild, tests) => spawnSync('sh', ['-e', '-c', script], {
    env: {
      ...process.env, CHANGES_RESULT: changes, TEST_REQUIRED: required,
      VERSION_RESULT: version, HAS_BUILD: hasBuild, TEST_RESULT: tests,
    },
    encoding: 'utf8',
  });
  for (const args of [
    ['success', 'false', 'skipped', '', 'skipped'], // Documentation-only PR.
    ['success', 'true', 'success', 'true', 'success'], // All matrix jobs passed.
    ['success', 'true', 'success', 'false', 'skipped'], // Release already published.
  ]) {
    assert.equal(run(...args).status, 0, args.join(', '));
  }
  for (const args of [
    ...['failure', 'cancelled', 'skipped'].map((result) => [result, 'false', 'skipped', '', 'skipped']),
    ...['failure', 'cancelled', 'skipped'].map((result) => ['success', 'true', result, '', 'skipped']),
    ...['failure', 'cancelled', 'skipped'].map((result) => ['success', 'true', 'success', 'true', result]),
    ['success', '', 'skipped', '', 'skipped'],
    ['success', 'true', 'success', '', 'skipped'],
    ['success', 'false', 'failure', '', 'skipped'],
  ]) {
    const result = run(...args);
    assert.notEqual(result.status, 0, args.join(', '));
    assert.match(result.stderr, /Image validation failed/);
  }
  const reserve = workflow.split('\n  reserve:\n')[1].split('\n  publish:\n')[0];
  assert.match(reserve, /needs\.test-result\.result == 'success'/);
  assert.match(reserve, /needs: \[changes, version, test-result\]/);
});

test('merge queue validation compares the combined commit with its base and cannot reserve releases', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const github = {
    event_name: 'merge_group',
    ref: 'refs/heads/gh-readonly-queue/main/pr-9',
    sha: 'queue-head',
    event: { merge_group: { base_sha: 'queue-base' } },
  };
  const evaluate = (expression) => new Function('github', `return ${expression};`)(github);
  const changes = workflow.split('\n  changes:\n')[1].split('\n  version:\n')[0];
  const version = workflow.split('\n  version:\n')[1].split('\n  test:\n')[0];
  const envValue = (job, key) => evaluate(job.match(new RegExp(`${key}: \\$\\{\\{ (.+) \\}\\}`))[1]);
  assert.equal(envValue(changes, 'BASE_SHA'), 'queue-base');
  assert.equal(envValue(changes, 'HEAD_SHA'), 'queue-head');
  assert.equal(envValue(version, 'HEAD_SHA'), 'queue-base');
  assert.equal(envValue(version, 'PUBLISH'), false);
  const reserve = workflow.split('\n  reserve:\n')[1].split('\n  publish:\n')[0];
  const condition = reserve.match(/\n    if: (.+)/)[1].replaceAll('needs.test-result', 'needs.testResult');
  const needs = {
    changes: { outputs: { build: 'true' } },
    testResult: { result: 'success' },
  };
  assert.equal(new Function('github', 'needs', 'always', `return ${condition};`)(github, needs, () => true), false);
});

test('test-only runs pull public images without registry authentication', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const testJob = workflow.split('\n  test:\n')[1].split('\n  publish:\n')[0];
  const steps = testJob.split('\n      - ');
  const pullIndex = steps.findIndex((step) => step.startsWith('name: Pull published image\n'));
  assert.ok(pullIndex > 0);
  assert.doesNotMatch(testJob, /docker\/login-action|packages: read/);
  const save = steps.find((step) => step.startsWith('name: Save tested architecture image\n'));
  assert.match(save, /if: needs\.changes\.outputs\.build == 'true' && github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/);
  assert.match(save, /docker save .* matomo-image-nginx:test/);
  assert.doesNotMatch(testJob, /docker push/);
  assert.match(testJob, /retention-days: 1/);
  assert.match(testJob, /overwrite: true/);
});

test('workflow builds only missing releases and publishes exact tags before aliases', () => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const testJob = workflow.split('\n  test:\n')[1].split('\n  publish:\n')[0];
  const pull = testJob.split('\n      - ').find((step) => step.startsWith('name: Pull published image\n'));
  assert.match(pull, /tag="matomo-\$\{VERSION%%\.\*\}-image-\$line"/);
  assert.match(workflow, /build_versions="\$\(VERSIONS="\$versions" node \.github\/scripts\/image-release\.mjs plan\)"/);
  assert.match(testJob, /needs\.version\.outputs\.has_build == 'true'/);
  const publish = workflow.split('\n  publish:\n')[1];
  assert.match(publish, /if \[ "\$missing" != '\[\]' \]; then/);
  assert.ok(publish.indexOf('buildah manifest push --all') < publish.indexOf('node .github/scripts/image-release.mjs aliases'));
  assert.match(publish, /pattern: image-\*-\$\{\{ needs\.version\.outputs\.image_version \}\}-\*/);
  assert.match(publish, /if: steps\.superseded\.outputs\.build == 'false' && needs\.version\.outputs\.has_build == 'true'/);
});

test('only missing Matomo and image combinations need builds', () => {
  const versions = [{ version: '5.14.3', current: false }, { version: '6.0.1', current: true }];
  const tags = [releaseTag('5.14.3', '0.1.0'), releaseTag('6.0.0', '0.1.0')];
  assert.deepEqual(missingVersions(versions, '0.1.0', tags), [versions[1]]);
  assert.deepEqual(missingVersions(versions, '0.1.1', tags), versions);
  assert.deepEqual(missingVersions(versions, '0.1.0', [...tags, releaseTag('6.0.1', '0.1.0')]), []);
  assert.throws(() => releaseTag('6.0.1-alpha', '0.1.0'));
});

test('aliases select newest Matomo release and image patch within their compatibility line', () => {
  const tags = [
    'matomo-6.0.9-image-0.1.9',
    'matomo-6.0.10-image-0.1.0',
    'matomo-6.0.10-image-0.1.2',
    'matomo-6.1.0-image-0.1.0',
    'matomo-6.1.0-image-0.2.0',
    'matomo-6.99.0-image-0.1.0-build-1-1-amd64',
  ];
  assert.deepEqual(convenienceTags(tags, '6.0.10', '0.1.0'), [
    { tag: 'matomo-6.0-image-0.1', source: 'matomo-6.0.10-image-0.1.2' },
    { tag: 'matomo-6-image-0.1', source: 'matomo-6.1.0-image-0.1.0' },
  ]);
  assert.throws(() => convenienceTags(tags, '7.0.0', '0.1.0'), /No release available/);
});

test('stable image major tags can advance across minor versions', () => {
  const tags = [
    'matomo-6.0.1-image-1.2.0',
    'matomo-6.0.2-image-1.2.1',
    'matomo-6.1.0-image-1.3.0',
    'matomo-6.2.0-image-2.0.0',
  ];
  assert.deepEqual(convenienceTags(tags, '6.0.1', '1.2.0'), [
    { tag: 'matomo-6.0-image-1.2', source: 'matomo-6.0.2-image-1.2.1' },
    { tag: 'matomo-6-image-1', source: 'matomo-6.1.0-image-1.3.0' },
  ]);
});

test('only missing or outdated convenience tags are updated', async () => {
  const aliases = [
    { tag: 'current', source: 'release' },
    { tag: 'old', source: 'release' },
    { tag: 'missing', source: 'release' },
  ];
  const digests = { current: 'new', old: 'old', release: 'new' };
  assert.deepEqual(await changedAliases(aliases, ['current', 'old', 'release'], async (tag) => digests[tag]), aliases.slice(1));
  assert.deepEqual(await changedAliases([aliases[0]], ['current', 'release'], async (tag) => digests[tag]), []);
  await assert.rejects(changedAliases([aliases[0]], ['current', 'release'], async () => { throw new Error('registry failed'); }), /registry failed/);
});

test('registry lookup paginates and fails explicitly on authorization and lookup errors', async () => {
  const calls = [];
  const fetchPage = async (url) => {
    calls.push(url);
    if (calls.length === 1) return new Response(JSON.stringify({ token: 'test-token' }));
    if (calls.length === 2) {
      return new Response(JSON.stringify({ name: 'owner/image', tags: ['first'] }), {
        headers: { link: '</v2/owner/image/tags/list?n=100&last=first>; rel="next"' },
      });
    }
    return new Response(JSON.stringify({ name: 'owner/image', tags: ['second'] }));
  };
  assert.deepEqual((await registryState('owner/image', 'actor', 'password', fetchPage)).tags, ['first', 'second']);
  assert.equal(calls.length, 3);
  await assert.rejects(registryState('owner/image', 'actor', 'password', async () => new Response('', { status: 403 })), /authorization failed/);
  let missingCount = 0;
  const missing = await registryState('owner/image', 'actor', 'password', async () => {
    if (++missingCount === 1) return new Response(JSON.stringify({ token: 'test-token' }));
    return new Response('', { status: 404 });
  });
  assert.deepEqual(missing.tags, []);
  let count = 0;
  await assert.rejects(registryState('owner/image', 'actor', 'password', async () => {
    if (++count === 1) return new Response(JSON.stringify({ token: 'test-token' }));
    return new Response('', { status: 401 });
  }), /tag lookup failed/);
});

test('registry manifest lookup requires a valid digest', async () => {
  let count = 0;
  const digest = `sha256:${'a'.repeat(64)}`;
  const registry = await registryState('owner/image', 'actor', 'password', async (_url, options) => {
    count++;
    if (count === 1) return new Response(JSON.stringify({ token: 'test-token' }));
    if (count === 2) return new Response(JSON.stringify({ name: 'owner/image', tags: ['release'] }));
    assert.equal(options.method, 'HEAD');
    return new Response(null, { headers: { 'docker-content-digest': digest } });
  });
  assert.equal(await registry.digest('release'), digest);
  const invalid = await registryState('owner/image', 'actor', 'password', async (url) => {
    if (url.includes('/token?')) return new Response(JSON.stringify({ token: 'test-token' }));
    if (url.includes('/tags/')) return new Response(JSON.stringify({ name: 'owner/image', tags: ['release'] }));
    return new Response(null);
  });
  await assert.rejects(invalid.digest('release'), /Missing GHCR manifest digest/);
});

test('publication processes Matomo 5 before current and repairs existing releases', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-publish-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Publish manifests only after both architectures pass\n')[1]
    .split('\n  # Describe each image version')[0];
  const script = step.split('        run: |\n')[1].split('\n').map((line) => line.replace(/^          /, '')).join('\n');
  writeFileSync(join(dir, 'node'), `#!/bin/sh
case "$2" in
  plan)
    case "$VERSIONS:$MISSING" in
      *5.14.3*:5|*6.0.1*:6|*:both) printf '%s\\n' '[{}]' ;;
      *) printf '%s\\n' '[]' ;;
    esac ;;
  aliases) printf '%s\\n' "alias-$MATOMO_VERSION matomo-$MATOMO_VERSION-image-0.1.0" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n', { mode: 0o755 });
  writeFileSync(join(dir, 'buildah'), '#!/bin/sh\nprintf "buildah %s\\n" "$*" >> "$CALLS"\ncase "$FAIL:$*" in 5:*5.14.3*) exit 1 ;; esac\n', { mode: 0o755 });
  const run = (missing, fail = '') => {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: dir,
      env: {
        ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, MISSING: missing, FAIL: fail, RUNNER_TEMP: '/tmp/runner',
        IMAGE: 'ghcr.io/owner/image', IMAGE_VERSION: '0.1.0',
        VERSIONS: JSON.stringify([{ version: '6.0.1', current: true }, { version: '5.14.3', current: false }]),
        GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '1',
      },
    });
    return { status: result.status, calls: readFileSync(calls, 'utf8') };
  };
  const existingResult = run('none');
  assert.equal(existingResult.status, 0);
  const existing = existingResult.calls;
  assert.doesNotMatch(existing, /buildah/);
  assert.match(existing, /create --tag ghcr\.io\/owner\/image:alias-6\.0\.1 ghcr\.io\/owner\/image:matomo-6\.0\.1-image-0\.1\.0/);
  const freshResult = run('both');
  assert.equal(freshResult.status, 0);
  const fresh = freshResult.calls;
  assert.match(fresh, /buildah manifest add localhost\/matomo-release-5\.14\.3 docker-archive:\/tmp\/runner\/images\/image-5\.14\.3-0\.1\.0-amd64\/image\.tar/);
  assert.match(fresh, /buildah manifest add localhost\/matomo-release-6\.0\.1 docker-archive:\/tmp\/runner\/images\/image-6\.0\.1-0\.1\.0-arm64\/image\.tar/);
  const five = fresh.indexOf('buildah manifest push --all localhost/matomo-release-5.14.3');
  const six = fresh.indexOf('buildah manifest push --all localhost/matomo-release-6.0.1');
  assert.ok(five >= 0 && six > five);
  for (const [missing, present, absent] of [['5', '5.14.3', '6.0.1'], ['6', '6.0.1', '5.14.3']]) {
    const result = run(missing);
    assert.equal(result.status, 0);
    const calls = result.calls;
    assert.ok(calls.includes(`buildah manifest push --all localhost/matomo-release-${present}`));
    assert.ok(!calls.includes(`buildah manifest push --all localhost/matomo-release-${absent}`));
  }
  const failed = run('both', '5');
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.calls, /matomo-release-6\.0\.1/);
});

test('reservation is retryable and rejects a tag on unrelated history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-reservation-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(work);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(work, 'image'), 'first\n');
  git('add', 'image');
  git('commit', '-qm', 'first');
  const commit = git('rev-parse', 'HEAD');
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const reserve = workflow.split('      - name: Reserve image version\n')[1].split('  # Move public')[0];
  const script = reserve.split('        run: |\n')[1].split('\n').map((line) => line.replace(/^          /, '')).join('\n');
  const output = join(dir, 'output');
  const run = (imageVersion) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: work,
    env: { ...process.env, IMAGE_VERSION: imageVersion, RELEASE_COMMIT: commit, GITHUB_OUTPUT: output },
  });
  assert.equal(run('0.1.1').status, 0);
  assert.equal(git('rev-parse', 'image-v0.1.1'), commit);
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'image-v0.1.1'], { encoding: 'utf8' }).trim(), commit);
  assert.equal(run('0.1.1').status, 0);
  git('checkout', '-q', '--orphan', 'unrelated');
  git('commit', '-qm', 'unrelated');
  git('tag', 'image-v0.1.2');
  git('checkout', '-q', 'main');
  assert.notEqual(run('0.1.2').status, 0);
  const publish = workflow.split('\n  publish:\n')[1];
  assert.match(publish, /if: always\(\) && needs\.reserve\.result == 'success' && needs\.reserve\.outputs\.ready == 'true'/);
});

test('conventional messages select the strongest compatible version bump', () => {
  assert.equal(changeType('fix: repair config'), 'patch');
  assert.equal(changeType('build(deps): update PHP'), 'patch');
  assert.equal(changeType('FeAt: add feature'), 'minor');
  assert.equal(changeType('fix(api)!: remove option'), 'breaking');
  assert.equal(changeType('chore: update\n\nBREAKING CHANGE: remove option'), 'breaking');
  assert.equal(changeType('fix: update\n\nBREAKING-CHANGE: remove option'), 'breaking');
  assert.throws(() => changeType('update the image'), /Conventional Commit/);
  assert.throws(() => changeType('\n\nfeat: a body is not a title'), /Conventional Commit/);
  assert.equal(nextVersion('0.1.0', 'patch'), '0.1.1');
  assert.equal(nextVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(nextVersion('0.1.0', 'breaking'), '0.2.0');
  assert.equal(nextVersion('1.2.3', 'breaking'), '2.0.0');
});

test('the first release is 0.1.0 and versions follow reserved tags afterwards', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-version-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const versionScript = fileURLToPath(new URL('../.github/scripts/image-version.mjs', import.meta.url));
  const version = () => execFileSync('node', [versionScript, 'version'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HEAD_SHA: '' },
  }).trim();
  const commit = (path, content, message) => {
    writeFileSync(join(dir, path), content);
    git('add', path);
    git('commit', '-qm', message);
  };
  // Without a reserved version, the first image-changing commit makes the
  // initial 0.1.0 release.
  commit('Dockerfile', 'initial\n', 'fix: initial image');
  assert.equal(version(), '0.1.0');
  git('tag', 'image-v0.1.0');
  assert.equal(version(), '0.1.0');
  commit('Dockerfile', 'changed\n', 'fix: repair image');
  assert.equal(version(), '0.1.1');
  commit('README.md', 'changed\n', 'feat: document image');
  assert.equal(version(), '0.1.1');
  commit('Dockerfile', 'changed again\n', 'feat: add feature');
  assert.equal(version(), '0.2.0');
  git('tag', 'image-v0.2.0');
  assert.equal(version(), '0.2.0');
  commit('Dockerfile', 'another change\n', 'fix!: remove option');
  assert.equal(version(), '0.3.0');
  assert.equal(version(), '0.3.0');
  commit('Dockerfile', 'invalid\n', 'not conventional');
  assert.notEqual(spawnSync('node', [versionScript, 'version'], {
    cwd: dir, env: { ...process.env, HEAD_SHA: '' },
  }).status, 0);
});

test('merged branches are versioned from their conventional commits, not merge commits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-merge-version-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  // The merge helper expects main to exist, so start from an initial commit.
  // Without a reserved version, its image change makes the first release 0.1.0.
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(dir, 'Dockerfile'), 'initial\n');
  git('add', 'Dockerfile');
  git('commit', '-qm', 'feat: initial image');
  const versionScript = fileURLToPath(new URL('../.github/scripts/image-version.mjs', import.meta.url));
  const version = () => execFileSync('node', [versionScript, 'version'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, HEAD_SHA: '' },
  }).trim();
  // Merge a branch into main without fast-forwarding, as pull requests do.
  const merge = (title, ...commits) => {
    git('checkout', '-q', '-b', 'feature');
    for (const [path, content, message] of commits) {
      writeFileSync(join(dir, path), content);
      git('add', path);
      git('commit', '-qm', message);
    }
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', 'feature', '-m', title);
    git('branch', '-q', '-D', 'feature');
  };
  const mergeTitle = (number) => `Merge pull request #${number} from test/feature`;
  // The root commit's image change is the 0.1.0 release; nothing is reserved
  // yet, so the merged fix keeps the version at 0.1.0 until it is tagged.
  assert.equal(version(), '0.1.0');
  merge(mergeTitle(1), ['Dockerfile', 'changed\n', 'fix: repair image']);
  assert.equal(version(), '0.1.0');
  git('tag', 'image-v0.1.0');
  // The merge commit's own message is not Conventional; the merged fix drives the bump.
  merge(mergeTitle(2), ['Dockerfile', 'changed again\n', 'fix: repair image']);
  assert.equal(version(), '0.1.1');
  // A merge whose branch only touches non-image files leaves the version alone.
  merge(mergeTitle(3), ['README.md', 'changed\n', 'docs: clarify deployment']);
  assert.equal(version(), '0.1.1');
  // The strongest bump across all merged branch commits wins.
  merge(mergeTitle(4),
    ['Dockerfile', 'docs merge\n', 'docs: explain image'],
    ['Dockerfile', 'feat merge\n', 'feat: add feature'],
    ['Dockerfile', 'breaking merge\n', 'chore!: restructure']);
  assert.equal(version(), '0.2.0');
  git('tag', 'image-v0.2.0');
  assert.equal(version(), '0.2.0');
  // A non-conventional branch commit still stops version selection.
  merge(mergeTitle(5), ['Dockerfile', 'invalid merge\n', 'not conventional']);
  assert.notEqual(spawnSync('node', [versionScript, 'version'], {
    cwd: dir, env: { ...process.env, HEAD_SHA: '' },
  }).status, 0);
});

test('merged-branch checks run on every pull request and merge queue before merging', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-check-pr-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  // The check lives in the changes job, which runs for every pull request,
  // so the message check does not depend on whether the image changes.
  const changes = workflow.split('\n  changes:\n')[1].split('\n  # Resolve both')[0];
  const check = changes.split('\n      - name: Check merged commits\n')[1].split('\n  # Resolve both')[0];
  // The check needs the release tooling installed before it runs.
  assert.ok(changes.indexOf('\n      - run: npm ci --ignore-scripts') < changes.indexOf('\n      - name: Check merged commits\n'));
  assert.match(check, /if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(check, /MERGE_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(check, /run: node \.github\/scripts\/image-version\.mjs check-pr/);

  // Reuse the merged-branch fixture: a merge with conventional commits passes,
  // and a merge introducing a non-conventional image commit fails.
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  // The merge helper expects a main branch to exist with an initial commit.
  // The commit must be non-image so the reserved tag below anchors a scan
  // that does not include it: without a reserved version, checks pass
  // without scanning history, because the first release is 0.1.0 anyway.
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'initial\n');
  git('add', 'README.md');
  git('commit', '-qm', 'Initial commit');
  const versionScript = fileURLToPath(new URL('../.github/scripts/image-version.mjs', import.meta.url));
  const merge = (title, ...commits) => {
    git('checkout', '-q', '-b', 'feature');
    for (const [path, content, message] of commits) {
      writeFileSync(join(dir, path), content);
      git('add', path);
      git('commit', '-qm', message);
    }
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', 'feature', '-m', title);
    git('branch', '-q', '-D', 'feature');
  };
  const checkMerge = (sha) => spawnSync('node', [versionScript, 'check-pr'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, MERGE_SHA: sha },
  });
  // A merge whose branch commits are conventional passes before merging.
  merge('Merge pull request #1 from test/feature', ['Dockerfile', 'changed\n', 'fix: repair image']);
  git('tag', 'image-v0.1.0');
  const valid = checkMerge(git('rev-parse', 'HEAD'));
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Conventional Commit messages/);
  // A merge introducing a non-conventional image commit fails before merging.
  merge('Merge pull request #2 from test/feature', ['Dockerfile', 'invalid\n', 'not conventional']);
  const invalidSha = git('rev-parse', 'HEAD');
  const invalid = checkMerge(invalidSha);
  assert.notEqual(invalid.status, 0,
    `check-pr unexpectedly passed for ${invalidSha}: ${invalid.stdout} ${invalid.stderr}`);
});

test('release notes group image changes since the previous published release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-notes-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  // Name the initial branch explicitly: git init uses the environment's
  // default branch name, which is not always main.
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'initial\n');
  git('add', 'README.md');
  git('commit', '-qm', 'Initial commit');
  const versionScript = fileURLToPath(new URL('../.github/scripts/image-version.mjs', import.meta.url));
  const notes = (version, released = []) => execFileSync('node', [versionScript, 'notes'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, IMAGE_VERSION: version, RELEASED_TAGS: released.join('\n') },
  });
  const commit = (path, content, message) => {
    writeFileSync(join(dir, path), content);
    git('add', path);
    git('commit', '-qm', message);
    return git('rev-parse', '--short=7', 'HEAD');
  };
  const packagesNote = 'Check the [packages section](https://github.com/tuuliplus/matomo-image-nginx/pkgs/container/matomo-image-nginx) for the available image tags and pull instructions.';
  git('tag', 'image-v0.1.0');
  assert.equal(notes('0.1.0'), `Initial image release.\n\nThe published image and its download instructions are in the [packages section](https://github.com/tuuliplus/matomo-image-nginx/pkgs/container/matomo-image-nginx).\n`);

  // A pull request merged with a merge commit contributes its own commits.
  git('checkout', '-q', '-b', 'feature');
  const fix = commit('Dockerfile', 'fix\n', 'fix(php): repair extension');
  commit('README.md', 'docs\n', 'docs: explain the fix');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', 'feature', '-m', 'Merge pull request #1 from test/feature');
  const breaking = commit('Dockerfile', 'breaking\n', 'feat!: drop option\n\nBREAKING CHANGE: Remove the option from\nyour configuration.');
  const build = commit('Dockerfile', 'build\n', 'build: update PHP');
  git('tag', 'image-v0.2.0');
  assert.equal(notes('0.2.0', ['image-v0.1.0']), [
    'Image changes since image-v0.1.0.',
    '',
    '### Breaking changes',
    '',
    `- drop option (${breaking})`,
    '  Remove the option from',
    '  your configuration.',
    '',
    '### Fixes',
    '',
    `- **php:** repair extension (${fix})`,
    '',
    '### Other changes',
    '',
    `- update PHP (${build})`,
    '',
    packagesNote,
    '',
  ].join('\n'));
  // Before any GitHub release exists, notes start from the oldest reserved version.
  assert.match(notes('0.2.0'), /^Image changes since image-v0\.1\.0\./);

  // A reserved but unpublished version's changes appear in the next release.
  const unpublished = commit('Dockerfile', 'unpublished\n', 'fix: unpublished change');
  git('tag', 'image-v0.2.1');
  const feature = commit('Dockerfile', 'feature\n', 'feat: add feature');
  commit('README.md', 'more docs\n', 'docs: describe feature');
  git('tag', 'image-v0.3.0');
  const next = notes('0.3.0', ['image-v0.1.0', 'image-v0.2.0']);
  assert.match(next, /^Image changes since image-v0\.2\.0\./);
  assert.match(next, new RegExp(`### Features\n\n- add feature \\(${feature}\\)`));
  assert.match(next, new RegExp(`### Fixes\n\n- unpublished change \\(${unpublished}\\)`));
  assert.doesNotMatch(next, /describe feature/);
  assert.match(notes('0.3.0', ['image-v0.1.0', 'image-v0.2.0', 'image-v0.2.1']), /^Image changes since image-v0\.2\.1\./);
});

test('releases are created once per published image version', (t) => {
  const workflow = readFileSync(new URL('../.github/workflows/image.yaml', import.meta.url), 'utf8');
  const publish = workflow.split('\n  publish:\n')[1].split('\n  release:\n')[0];
  const release = workflow.split('\n  release:\n')[1];
  // Only the release job gets repository write access, not image publication.
  assert.match(publish, /permissions:\n      contents: read\n      packages: write\n/);
  assert.match(publish, /superseded: \$\{\{ steps\.superseded\.outputs\.build \}\}/);
  assert.match(release, /permissions:\n      contents: write\n    steps:/);
  assert.match(release, /needs: \[version, publish\]/);
  const expression = release.match(/\n    if: (.+)/)[1];
  const condition = new Function('needs', 'always', `return ${expression};`);
  const always = () => true;
  assert.equal(condition({ publish: { result: 'success', outputs: { superseded: 'false' } } }, always), true);
  assert.equal(condition({ publish: { result: 'success', outputs: { superseded: 'true' } } }, always), false);
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(condition({ publish: { result, outputs: {} } }, always), false);
  }

  const dir = mkdtempSync(join(tmpdir(), 'matomo-release-job-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const calls = join(dir, 'calls');
  // Fake gh and node record calls; gh reports whether the release exists.
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "gh $*" >> "$CALLS"
case "$1 $2" in
  "release view") [ "$EXISTS" = true ] ;;
  "release list") printf 'image-v0.1.0\\n' ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, 'node'), `#!/bin/sh
echo "node $* released=$RELEASED_TAGS" >> "$CALLS"
echo notes
`, { mode: 0o755 });
  const step = release.split('      - name: Create release\n')[1];
  const script = step.split('        run: |\n')[1].split('\n').map((line) => line.replace(/^          /, '')).join('\n');
  const run = (exists) => {
    writeFileSync(calls, '');
    const result = spawnSync('bash', ['-e', '-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, EXISTS: exists, IMAGE_VERSION: '0.2.0', RUNNER_TEMP: dir },
    });
    assert.equal(result.status, 0, String(result.stderr));
    return readFileSync(calls, 'utf8');
  };
  const existing = run('true');
  assert.doesNotMatch(existing, /release create|node/);
  const created = run('false');
  assert.match(created, /node \.github\/scripts\/image-version\.mjs notes released=image-v0\.1\.0/);
  assert.ok(created.includes(`gh release create image-v0.2.0 --verify-tag --title image-v0.2.0 --notes-file ${dir}/notes.md`));
  assert.equal(readFileSync(join(dir, 'notes.md'), 'utf8'), 'notes\n');
});

test('change detection distinguishes image, test, example and unrelated changes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matomo-workflow-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Workflow test');
  git('config', 'user.email', 'workflow-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const commit = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    git('add', path);
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const check = (base, head, expected, event = 'push') => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    execFileSync('sh', [script], {
      cwd: dir,
      env: { ...process.env, EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
    });
    assert.equal(readFileSync(output, 'utf8'), expected);
  };
  const none = 'build=false\ntest=false\n';
  const tests = 'build=false\ntest=true\n';
  const build = 'build=true\ntest=true\n';

  let base = commit('README.md', 'initial');
  for (const [path, expected] of [
    ['README.md', none],
    ['tests/image.sh', tests],
    ['example/compose.example.yaml', tests],
    ['image/config.php', build],
    ['Dockerfile', build],
    ['LICENSE', build],
    ['.dockerignore', build],
    ['.github/workflows/image.yaml', build],
    ['.github/scripts/image-changes.sh', build],
    ['package.json', build],
    ['package-lock.json', build],
    ['.github/scripts/image-release.mjs', build],
  ]) {
    const head = commit(path, 'changed');
    check(base, head, expected);
    check(base, head, expected, 'pull_request');
    check(base, head, expected, 'merge_group');
    base = head;
  }

  const beforeMultipleCommits = base;
  commit('image/config.php', 'changed again');
  let head = commit('README.md', 'changed again');
  check(beforeMultipleCommits, head, build);
  check(beforeMultipleCommits, head, build, 'merge_group');
  check(head, head, none);
  git('rm', '-q', 'image/config.php');
  git('commit', '-qm', 'delete image file');
  const afterDeletion = git('rev-parse', 'HEAD');
  check(head, afterDeletion, build);
  head = afterDeletion;
  check('0000000000000000000000000000000000000000', head, build);
  check('', head, build, 'schedule');
  check('', head, build, 'workflow_dispatch');

  const failed = spawnSync('sh', [script], {
    cwd: dir,
    env: { ...process.env, EVENT_NAME: 'push', BASE_SHA: 'missing', HEAD_SHA: head, GITHUB_OUTPUT: join(dir, 'output') },
  });
  assert.notEqual(failed.status, 0);
});
