import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { type TestContext, test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const script = join(root, 'scripts/ci/docker-build.sh');
const digest = `sha256:${'a'.repeat(64)}`;
const base = `public.ecr.aws/docker/library/node:26.0.0-bookworm-slim@${digest}`;
const fallback = (registry: string) => `--build-context ${base}=docker-image://${registry}/library/node@${digest}`;

// What BuildKit prints (ECR's refusal is copied from CI run 50411006259).
const outcomes = {
  built: ['#1 DONE 0.0s', 0],
  refused: [
    'ERROR: failed to solve: failed to resolve source metadata: 429 Too Many Requests\ntoomanyrequests: Data limit exceeded',
    1,
  ],
  absent: ['ERROR: failed to solve: failed to resolve source metadata for mirror.gcr.io/x: not found', 1],
  broken: ['ERROR: failed to solve: process "/bin/sh -c chown" did not complete successfully: exit code: 1', 17],
} as const;

/** Runs the script with a fake `docker` on PATH that answers each call with the next outcome. */
function dockerBuild(
  t: TestContext,
  answers: (keyof typeof outcomes)[],
  { from = base, args }: { from?: string; args?: string[] } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'insignia-docker-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'Dockerfile'), `# comment\nFROM ${from}\nCOPY . /srv\n`);
  const calls = join(dir, 'calls');
  const cases = answers.map((name, index) => {
    const [output, status] = outcomes[name];
    return `${index + 1}) printf '%s\\n' '${output}' >&2; exit ${status} ;;`;
  });
  writeFileSync(
    join(dir, 'docker'),
    `#!/usr/bin/env bash\necho "$*" >> '${calls}'\ncase $(wc -l < '${calls}') in\n${cases.join('\n')}\n*) exit 99 ;;\nesac\n`,
  );
  chmodSync(join(dir, 'docker'), 0o755);
  const result = spawnSync('bash', [script, ...(args ?? ['--iidfile', 'image.id', dir])], {
    cwd: root,
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stderr: result.stderr,
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [],
    plain: `build --iidfile image.id ${dir}`,
  };
}

test('a build ECR serves runs once, as given', (t) => {
  const run = dockerBuild(t, ['built']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, [run.plain]);
});

test('a refused build runs again with the same digest from mirror.gcr.io', (t) => {
  const run = dockerBuild(t, ['refused', 'built']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, [run.plain, run.plain.replace('build', `build ${fallback('mirror.gcr.io')}`)]);
  assert.match(run.stderr, /toomanyrequests: Data limit exceeded/);
});

test('docker.io is the last resort, also when the mirror lacks the digest', (t) => {
  for (const mirror of ['refused', 'absent'] as const) {
    const run = dockerBuild(t, ['refused', mirror, 'built']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.calls.length, 3, mirror);
    assert.equal(run.calls[2], run.plain.replace('build', `build ${fallback('docker.io')}`));
  }
});

test('a build every registry refuses fails', (t) => {
  const run = dockerBuild(t, ['refused', 'refused', 'refused']);
  assert.equal(run.status, 1);
  assert.equal(run.calls.length, 3);
});

test('any other failure keeps its output and exit code and is not retried', (t) => {
  for (const answers of [['broken'], ['refused', 'broken']] as const) {
    const run = dockerBuild(t, [...answers]);
    assert.equal(run.status, 17);
    assert.equal(run.calls.length, answers.length);
    assert.match(run.stderr, /process "\/bin\/sh -c chown" did not complete successfully/);
  }
});

test('a base that is not pinned by digest never builds', (t) => {
  for (const from of ['public.ecr.aws/docker/library/node:26.0.0-bookworm-slim', `${base}\nFROM scratch`]) {
    const run = dockerBuild(t, ['built'], { from });
    assert.notEqual(run.status, 0, from);
    assert.deepEqual(run.calls, []);
  }
});

test('every base CI builds has another registry to fall back to', (t) => {
  for (const [file, repository] of [
    ['.github/actions/postgres/Dockerfile', 'library/postgres'],
    ['apps/site/Dockerfile', 'nginxinc/nginx-unprivileged'],
    ['deployment/alerts/Dockerfile.heartbeat', 'library/node'],
    ['deployment/release-verifier/Dockerfile', 'library/node'],
    ['scripts/runtime/Dockerfile.web', 'library/node'],
    ['scripts/worker/Dockerfile', 'library/node'],
  ] as const) {
    const pin = /^FROM \S+@(sha256:[0-9a-f]{64})$/m.exec(readFileSync(join(root, file), 'utf8'))?.[1];
    assert.ok(pin, file);
    const run = dockerBuild(t, ['refused', 'built'], { args: ['--file', file, 'context'] });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(
      run.calls[1]?.includes(`=docker-image://mirror.gcr.io/${repository}@${pin} --file ${file}`),
      run.calls[1],
    );
  }
});
