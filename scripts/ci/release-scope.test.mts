import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { classifyReleaseScope, touchesReleasePath } from './release-scope.mts';

test('release-path changes select packaging and images on pull requests', () => {
  for (const file of [
    'deployment/m5-runtime/signing-owner-compose.yaml',
    'deployment/alerts/Dockerfile.heartbeat',
    'scripts/worker/build-worker.sh',
    'scripts/runtime/build-web.sh',
    'scripts/release/promote-check.mts',
    'scripts/ci/package-operations.mts',
    'scripts/operations/heartbeat-snapshot.mts',
    'apps/site/Dockerfile',
    '.github/workflows/ci.yml',
    '.github/actions/restore-workspace/action.yml',
    'apps/web/package.json',
    'pnpm-lock.yaml',
    '.node-version',
    'apps/web/test/admin/selected-publication-stress-browser.test.mts',
  ])
    assert.equal(touchesReleasePath([file]), true, file);
  for (const file of ['apps/web/src/server/app.ts', 'frontend/designer/src/designer.tsx', 'docs/delivery/state.md'])
    assert.equal(touchesReleasePath([file]), false, file);
});

test('merge groups, pushes, release branches and unreadable refs always select the release path', () => {
  const cwd = tmpdir();
  assert.equal(classifyReleaseScope({ cwd, event: 'push' }).release, true);
  assert.equal(classifyReleaseScope({ cwd, event: 'merge_group' }).release, true);
  assert.equal(classifyReleaseScope({ cwd, event: 'pull_request', headRef: 'release/2026-12' }).release, true);
  assert.equal(classifyReleaseScope({ cwd, event: 'pull_request', base: 'main', head: 'HEAD' }).release, true);
  const missing = 'a'.repeat(40);
  assert.equal(classifyReleaseScope({ cwd, event: 'pull_request', base: missing, head: missing }).release, true);
});

test('pull requests read the actual commit diff', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'insignia-release-scope-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (file: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), `${file}\n`);
    git('add', '-A');
    git('-c', 'user.name=CI fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '--initial-branch=main');
    const base = commit('README.md');
    const product = commit('apps/web/src/page.ts');
    const release = commit('scripts/worker/build-worker.sh');
    const scope = (head: string) => classifyReleaseScope({ cwd, event: 'pull_request', headRef: 'fix/x', base, head });
    assert.deepEqual(scope(product), { release: false, reason: 'NO_RELEASE_PATH_CHANGE' });
    assert.deepEqual(scope(release), { release: true, reason: 'RELEASE_PATH_CHANGED' });
    // A merge group keeps the archives main publishes, so it packages even without a release-path change.
    const group = (head: string) => classifyReleaseScope({ cwd, event: 'merge_group', base, head });
    assert.deepEqual(group(product), { release: true, reason: 'NOT_PULL_REQUEST' });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
