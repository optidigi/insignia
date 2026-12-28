import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveJobs } from './release-source.mts';
import { runOf, stepsOf, workflowSource } from './workflow-source.mts';

const allImages = ['web', 'worker', 'heartbeat', 'inspector-host', 'site'];
test('custody follows the CI workflow and the job names it reads', () => {
  const workflow = workflowSource('ci');
  const images = workflowSource('images');
  const name = workflow.match(/^name: (.+)$/m)?.[1];
  assert.match(
    images,
    new RegExp(`\\n {4}workflows: \\[${name}\\]\\n {4}types: \\[completed\\]\\n {4}branches: \\[main\\]\\n`),
  );
  assert.match(
    images,
    /if: github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push'/,
  );
  const jobNames = ['packages', 'web-images', 'site'].map(
    (job) => stepsOf(workflow, job).block.match(/^ {4}name: (.+)$/m)?.[1],
  );
  assert.deepEqual(jobNames, [...archiveJobs]);
  assert.match(images, /run-id: \$\{\{ steps\.source\.outputs\.run-id \}\}\n/);
});
function lineWith(source: string, needle: string) {
  const lines = source.split('\n').filter((line) => line.includes(needle));
  assert.equal(lines.length, 1, needle);
  return lines[0] as string;
}
function bashFunction(source: string, start: string, end: string) {
  const at = source.indexOf(start);
  assert.ok(at >= 0, start);
  const stop = source.indexOf(end, at);
  assert.ok(stop > at, end);
  return source.slice(at, stop + end.length);
}
function bash(script: string, env: Record<string, string>, cwd = '/') {
  return spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}
function stubbed(command: string, body: string) {
  const bin = mkdtempSync(join(tmpdir(), 'insignia-stub-'));
  writeFileSync(join(bin, command), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return { bin, PATH: `${bin}:${process.env.PATH}` };
}
test('the site checksum written by CI verifies where custody downloads it', () => {
  const runtime = workflowSource('ci');
  const images = workflowSource('images');
  const write = lineWith(runtime, 'site-image.tar > site-image.tar.sha256');
  const verify = lineWith(images, 'sha256sum -c site-image.tar.sha256');
  const work = mkdtempSync(join(tmpdir(), 'insignia-site-sum-'));
  try {
    const out = join(work, 'runtime-runner', 'insignia-site-artifact');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'site-image.tar'), 'qualified bytes');
    assert.equal(bash(write, { out }, work).status, 0);
    const dir = join(work, 'custody-runner', 'images');
    const artifact = join(dir, 'site-image-77-1');
    mkdirSync(artifact, { recursive: true });
    for (const file of ['site-image.tar', 'site-image.tar.sha256'])
      writeFileSync(join(artifact, file), readFileSync(join(out, file)));
    rmSync(join(work, 'runtime-runner'), { recursive: true });
    const ok = bash(verify, { dir });
    assert.equal(ok.status, 0, ok.stderr);
    writeFileSync(join(artifact, 'site-image.tar'), 'tampered bytes');
    assert.notEqual(bash(verify, { dir }).status, 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
test('custody keeps only the newest attempt of each archive after re-running failed jobs', () => {
  const images = workflowSource('images');
  const script = runOf(images, 'Keep the newest attempt of each archive');
  const temp = mkdtempSync(join(tmpdir(), 'insignia-attempts-'));
  try {
    const dir = join(temp, 'images');
    const present = [
      'site-image-77-1',
      'm5-web-image-77-1',
      'm5-web-image-77-2',
      'artwork-inspector-77-3',
      'artwork-inspector-77-10',
      'operations-runtime-77-2',
    ];
    for (const name of present) mkdirSync(join(dir, name), { recursive: true });
    const result = bash(script, { RUNNER_TEMP: temp, RUN_ID: '77' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(dir).sort(), [
      'artwork-inspector-77-10',
      'm5-web-image-77-2',
      'operations-runtime-77-2',
      'site-image-77-1',
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test('a missing image tag counts as missing; any other registry error fails', () => {
  const images = workflowSource('images');
  const release = workflowSource('release');
  const skopeo = stubbed(
    'skopeo',
    `ref="\${*: -1}"
case $ref in
  *missing*) echo "Error: reading manifest $ref: manifest unknown" >&2; exit 1 ;;
  *boom*) echo "Error: pinging container registry ghcr.io: connection refused" >&2; exit 1 ;;
  *) echo '{}' ;;
esac`,
  );
  const curl = stubbed(
    'curl',
    `url="\${*: -1}"
case $url in
  *boom*) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
  *missing*) printf 404 ;;
  *broken*) printf 500 ;;
  *) printf 200 ;;
esac`,
  );
  try {
    const custody = [
      'owner=o',
      lineWith(images, '          names=(web worker'),
      bashFunction(images, '          exists() {', '\n          }\n'),
      lineWith(images, '          has_all() {'),
      'if has_all "$1"; then echo complete; else echo incomplete; fi',
    ].join('\n');
    const releaseCheck = [
      'say() { echo "$*"; }',
      'IMAGES="ghcr.io/o/a ghcr.io/o/b"; COMMIT_TAG="sha-{sha}"; accept=x',
      'declare -A pull=([o/a]=t [o/b]=t)',
      bashFunction(release, '          has_all() {', '\n          }\n'),
      'if has_all "$1"; then echo complete; else echo incomplete; fi',
    ].join('\n');
    for (const [script, PATH] of [
      [custody, skopeo.PATH],
      [releaseCheck, curl.PATH],
    ] as const) {
      const run = (commit: string) =>
        spawnSync('bash', ['-c', `set -euo pipefail\n${script}`, 'check', commit], {
          env: { ...process.env, PATH },
          encoding: 'utf8',
        });
      assert.equal(run('good').stdout.trim(), 'complete');
      assert.equal(run('missing').stdout.trim(), 'incomplete');
      assert.equal(run('missing').status, 0);
      assert.notEqual(run('boom').status, 0);
      assert.doesNotMatch(run('boom').stdout, /incomplete/);
      if (script === releaseCheck) assert.notEqual(run('broken').status, 0);
    }
  } finally {
    rmSync(skopeo.bin, { recursive: true, force: true });
    rmSync(curl.bin, { recursive: true, force: true });
  }
});
test('one release workflow releases the app and the site together', () => {
  const release = workflowSource('release');
  const images = (release.match(/\n {2}IMAGES: >-\n((?: {4}\S+\n)+)/)?.[1] ?? '').trim().split(/\s+/);
  assert.deepEqual(
    images,
    allImages.map((name) => `ghcr.io/optidigi/insignia-${name}`),
  );
  assert.match(release, /\n {2}COMMIT_TAG: sha-\{sha\}\n/);
  assert.match(release, /\n {2}APP_PATHS: ""\n/);
  assert.match(release, /\n {2}STABLE_GIT_TAG: stable\n/);
  // Only a person or a v* tag releases: a schedule would release past a rollback.
  assert.match(
    release,
    /\non:\n {2}workflow_dispatch:\n {4}inputs:\n {6}commit:\n(?: {8}.+\n)+ {2}push:\n {4}tags: \["v\*"\]\n\npermissions:\n/,
  );
  assert.match(release, /\n {2}group: release\n/);
  assert.match(release, /has_all\(\) \{\n {12}local image repo code\n {12}for image in \$IMAGES; do/);
  assert.match(release, /if has_all "\$c"; then found=\$c; break; fi/);
});
test('custody reads a just-pushed tag again while GHCR shows it unknown or stale, then gives up', () => {
  const images = workflowSource('images');
  const functions = [...images.matchAll(/\n {10}pushed_digest\(\) \{\n[\s\S]*?\n {10}\}\n/g)].map(([body]) => body);
  assert.equal(functions.length, 2);
  assert.equal(functions[0], functions[1]);
  assert.match(images, /\n {14}pushed=\$\(pushed_digest "\$ref" "\$expected"\)\n/);
  assert.match(images, /\n {12}moved=\$\(pushed_digest "\$ref:main" "\$\{want\[\$name\]\}"\)\n/);
  const temp = mkdtempSync(join(tmpdir(), 'insignia-pushed-'));
  // "manifest unknown" for UNKNOWN reads, the old manifest for STALE reads, then the new one.
  const skopeo = stubbed(
    'skopeo',
    `count=$(( $(cat "$RUNNER_TEMP/count" 2>/dev/null || echo 0) + 1 )); echo "$count" > "$RUNNER_TEMP/count"
if (( count <= UNKNOWN )); then echo "manifest unknown" >&2; exit 1; fi
if (( count <= UNKNOWN + STALE )); then printf '{"old":1}'; else printf '{"new":1}'; fi`,
  );
  writeFileSync(join(skopeo.bin, 'sleep'), '#!/usr/bin/env bash\necho "$1" >> "$RUNNER_TEMP/sleeps"\n', {
    mode: 0o755,
  });
  const digest = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;
  try {
    const run = (unknown: number, stale: number) => {
      rmSync(join(temp, 'count'), { force: true });
      rmSync(join(temp, 'sleeps'), { force: true });
      return bash(`${functions[0]}\npushed_digest ghcr.io/o/insignia-web:sha-1 ${digest('{"new":1}')}`, {
        PATH: skopeo.PATH,
        RUNNER_TEMP: temp,
        UNKNOWN: String(unknown),
        STALE: String(stale),
      });
    };
    const reads = () => readFileSync(join(temp, 'count'), 'utf8').trim();
    const sleeps = () => readFileSync(join(temp, 'sleeps'), 'utf8').trim().split('\n');
    const late = run(2, 2);
    assert.equal(late.status, 0, late.stderr);
    assert.equal(late.stdout.trim(), digest('{"new":1}'));
    assert.equal(reads(), '5');
    assert.deepEqual(sleeps(), ['3', '6', '9', '12']);
    const stale = run(0, 9);
    assert.equal(stale.status, 0, stale.stderr);
    assert.equal(stale.stdout.trim(), digest('{"old":1}'));
    assert.equal(reads(), '5');
    const gone = run(9, 0);
    assert.notEqual(gone.status, 0);
    assert.match(gone.stderr, /::error::Cannot read ghcr\.io\/o\/insignia-web:sha-1 after pushing it/);
    assert.equal(reads(), '5');
    const first = run(0, 0);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(reads(), '1');
    assert.throws(() => readFileSync(join(temp, 'sleeps')), /ENOENT/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(skopeo.bin, { recursive: true, force: true });
  }
});
