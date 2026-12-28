import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { runOf, workflowSource } from './workflow-source.mts';

// Runs the workflow's own script against a local origin; only curl (GHCR) and gh (check runs) are stubs.
const source = workflowSource('release');
const script = runOf(source, 'Release');
const setting = (name: string) => source.match(new RegExp(`^ {2}${name}: '?(.*?)'?$`, 'm'))?.[1] ?? '';

const renovate = '29139614+renovate[bot]@users.noreply.github.com';
const person = 'person@example.invalid';
const lockfile = (pgBoss: string, other = 1, shopify = 15) =>
  `packages:\n\n  '@shopify/shopify-api@${shopify}.0.0':\n\n  other@${other}.0.0:\n\n  pg-boss@${pgBoss}:\n`;
const green = 'ci\tcompleted\tsuccess\nrelease\tin_progress\t\nsuites\tcompleted\tskipped\n';

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'insignia-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_COMMITTER_NAME: 'x',
    GIT_COMMITTER_EMAIL: 'x@example.invalid',
    GIT_AUTHOR_NAME: 'x',
  };
  const git = (args: string[], email = person) =>
    execFileSync('git', args, {
      cwd,
      env: { ...env, GIT_AUTHOR_EMAIL: email },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  for (const path of [cwd, bin]) mkdirSync(path);
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', join(root, 'origin')], { env });
  git(['init', '-q', '--initial-branch=main']);
  git(['remote', 'add', 'origin', join(root, 'origin')]);
  writeFileSync(
    join(bin, 'curl'),
    `#!/usr/bin/env bash
args="$*"; url="\${*: -1}"; headers=; out=
while (($#)); do case $1 in -D) headers=$2 ;; -o) out=$2 ;; esac; shift; done
case "$args" in
  *' PUT '*) echo "$url" >> "$STUB/puts" ;;
  *' -I '*) if [[ -n $MISSING && $url == *"$MISSING" ]]; then printf 404; else printf 200; fi ;;
  */token*) echo '{"token":"t"}' ;;
  *) printf 'content-type: x/y\\ndocker-content-digest: sha256:d\\n' > "$headers"; echo '{}' > "$out" ;;
esac\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\nprintf "%s" "$CHECKS"\n', { mode: 0o755 });
  const commit = (email: string, files: Record<string, string>, message = 'update') => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', message], email);
    git(['push', '-q', 'origin', 'main']);
    return git(['rev-parse', 'HEAD']);
  };
  const first = commit(person, { '.node-version': '26.1.0\n', 'pnpm-lock.yaml': lockfile('12.1.0') });
  git(['tag', 'stable']);
  git(['push', '-q', 'origin', 'stable']);
  const remote = (ref: string) => git(['ls-remote', 'origin', ref]).split('\t')[0] ?? '';
  const release = (event: string, input: Record<string, string> = {}, status = 0) => {
    const puts = join(root, 'puts');
    rmSync(puts, { force: true });
    for (const left of ['m', 'released']) rmSync(join(cwd, left), { recursive: true, force: true });
    const result = spawnSync('bash', ['-c', script], {
      cwd,
      env: {
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        STUB: root,
        GITHUB_STEP_SUMMARY: join(root, 'summary'),
        GITHUB_EVENT_NAME: event,
        GITHUB_JOB: 'release',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: git(['rev-parse', 'HEAD']),
        GH_TOKEN: 'x',
        INPUT_COMMIT: '',
        CHECKS: green,
        MISSING: '',
        IMAGES: 'ghcr.io/o/a ghcr.io/o/b',
        ...Object.fromEntries(
          ['COMMIT_TAG', 'STABLE_GIT_TAG', 'AUTO_PATHS'].map((name) => [name, setting(name)] as const),
        ),
        APP_PATHS: '',
        ...input,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return {
      said: result.stdout.trim(),
      images: existsSync(puts) ? readFileSync(puts, 'utf8').trim().split('\n') : [],
    };
  };
  return { git, commit, first, remote, release };
}

test('the schedule releases main when only Renovate changed dependency files', (t) => {
  const { commit, remote, release } = repository(t);
  assert.deepEqual(release('schedule').images, []);
  commit(renovate, { 'pnpm-lock.yaml': lockfile('12.1.0', 2), 'apps/web/package.json': '{}' });
  const head = commit(
    renovate,
    { '.node-version': '26.2.0\n', 'scripts/worker/Dockerfile': 'FROM x\n' },
    `node\n\nCo-authored-by: renovate[bot] <${renovate}>`,
  );
  const { images } = release('schedule');
  assert.deepEqual(images, ['https://ghcr.io/v2/o/a/manifests/stable', 'https://ghcr.io/v2/o/b/manifests/stable']);
  assert.equal(remote('refs/tags/stable'), head);
  assert.equal(remote('refs/tags/release-hold'), '');
  assert.match(release('schedule').said, /nothing new/);
});

test('the schedule leaves everything else to a person, in one line', (t) => {
  for (const [files, reason, options] of [
    [{ 'package.json': '{}' }, /more than Renovate/, { email: person }],
    [{ 'package.json': '{}' }, /more than Renovate/, { message: `x\n\nCo-Authored-By: P <${person}>` }],
    [{ 'packages/database/migrations/20270101000000_x.sql': '' }, /not only dependency files.*migrations/, {}],
    [{ 'packages/shopify/src/runtime-release-profile.ts': '' }, /not only dependency files/, {}],
    [{ 'Cargo.lock': '' }, /not only dependency files.*Cargo\.lock/, {}],
    [{ 'crates/cart-transform/Cargo.toml': '' }, /not only dependency files/, {}],
    [{ 'package.json': '{}' }, /more than Renovate/, { message: 'x\n\nCo-authored-by: P <root>\n\nlast paragraph' }],
    [{ 'pnpm-lock.yaml': lockfile('12.2.0') }, /library changed: pg-boss@12\.2\.0/, {}],
    [{ 'pnpm-lock.yaml': lockfile('12.1.0', 1, 16) }, /library changed: @shopify\/shopify-api@16\.0\.0/, {}],
    [{ '.node-version': '27.0.0\n' }, /Node 26 became 27/, {}],
    [{ 'package.json': '{}' }, /CI has not passed/, { env: { CHECKS: '' } }],
    [{ 'package.json': '{}' }, /'images' is not green/, { env: { CHECKS: `${green}images\tin_progress\t\n` } }],
    [{ 'package.json': '{}' }, /'suites' is not green/, { env: { CHECKS: `${green}suites\tcompleted\tfailure\n` } }],
  ] as [Record<string, string>, RegExp, { email?: string; message?: string; env?: Record<string, string> }][]) {
    const { commit, first, remote, release } = repository(t);
    commit(options.email ?? renovate, files, options.message);
    const { said, images } = release('schedule', options.env);
    assert.match(said, reason);
    assert.equal(said.split('\n').length, 1, said);
    assert.deepEqual(images, []);
    assert.equal(remote('refs/tags/stable'), first);
  }
});

test('the schedule waits for the images of main itself, and for main to contain the last release', (t) => {
  const { git, commit, release } = repository(t);
  const head = commit(renovate, { 'package.json': '{}' });
  assert.match(release('schedule', { MISSING: `b/manifests/sha-${head}` }).said, /no complete image set yet/);
  git(['checkout', '-q', '-b', 'side', 'HEAD~1']);
  git(['commit', '-q', '--allow-empty', '-m', 'side']);
  git(['tag', '-f', 'stable']);
  assert.match(release('schedule').said, /does not contain the last release/);
});

test('releasing an older commit pauses the schedule until main is released by hand', (t) => {
  const { git, commit, first, remote, release } = repository(t);
  const head = commit(renovate, { 'package.json': '{}' });
  assert.equal(release('workflow_dispatch', { INPUT_COMMIT: first }).images.length, 2);
  assert.equal(remote('refs/tags/stable'), first);
  assert.equal(remote('refs/tags/release-hold'), head);
  git(['fetch', '-q', '--tags', 'origin']);
  const held = release('schedule');
  assert.match(held.said, /paused/);
  assert.deepEqual(held.images, []);
  assert.equal(release('workflow_dispatch').images.length, 2);
  assert.equal(remote('refs/tags/stable'), head);
  assert.equal(remote('refs/tags/release-hold'), '');
});

test('a rollback that cannot pause the schedule still goes ahead, but ends red', (t) => {
  const { git, commit, first, remote, release } = repository(t);
  commit(renovate, { 'package.json': '{}' });
  const hook = join(git(['remote', 'get-url', 'origin']), 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" != refs/tags/release-hold ]\n', { mode: 0o755 });
  const { said, images } = release('workflow_dispatch', { INPUT_COMMIT: first }, 1);
  assert.equal(images.length, 2);
  assert.equal(remote('refs/tags/stable'), first);
  assert.match(said, /Released, but automatic releases are not paused/);
});
