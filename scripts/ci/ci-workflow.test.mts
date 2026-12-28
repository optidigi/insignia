import assert from 'node:assert/strict';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { runOf, stepsOf, workflowSource } from './workflow-source.mts';

function jobIds(source: string) {
  return [...source.slice(source.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z-]+):$/gm)].map((match) => match[1]);
}
test('the ci gate waits for every other job and names each one', () => {
  const source = workflowSource('ci');
  const work = jobIds(source).filter((id) => id !== 'ci');
  const gate = stepsOf(source, 'ci').block;
  assert.match(gate, new RegExp(`\\n {4}needs: \\[${work.join(', ')}\\]\\n {4}if: always\\(\\)\\n`));
  assert.ok(gate.includes(`\n          for job in ${work.join(' ')}; do\n`));
});
test('CI runs every scripts/ci test file', () => {
  const source = workflowSource('ci');
  for (const file of readdirSync(import.meta.dirname).filter((name) => name.endsWith('.test.mts')))
    assert.ok(source.includes(` scripts/ci/${file}`), file);
});
test('the ci gate passes only when every job the route selected succeeded and the rest were skipped', () => {
  const command = runOf(workflowSource('ci'), 'Require every job the route selected');
  const all = (result: string) =>
    Object.fromEntries(
      [
        'build',
        'suites',
        'database',
        'postgres-tools',
        'qualification',
        'web-backend',
        'packages',
        'web-images',
        'site',
      ].map((job) => [job, { result: job === 'build' ? 'success' : result }]),
    );
  const full = (packages: string, changes: Record<string, string> = {}) => {
    const needs = { ...all('success'), packages: { result: packages }, 'web-images': { result: packages } } as Record<
      string,
      { result: string }
    >;
    for (const [job, result] of Object.entries(changes)) needs[job] = { result };
    return needs;
  };
  for (const [event, route, release, needs, status] of [
    ['pull_request', 'full', 'false', full('skipped'), 0],
    ['merge_group', 'full', 'false', full('skipped'), 1],
    ['merge_group', 'full', 'true', full('success'), 0],
    ['merge_group', 'full', 'true', full('success', { 'web-images': 'skipped' }), 1],
    ['pull_request', 'full', 'true', full('success'), 0],
    ['pull_request', 'full', 'true', full('success', { 'web-images': 'failure' }), 1],
    ['push', 'full', 'true', full('success'), 0],
    ['push', 'full', 'false', full('skipped'), 1],
    ['push', 'full', 'true', full('skipped'), 1],
    ['push', 'full', 'true', full('success', { site: 'failure' }), 1],
    ['push', 'full', 'true', full('success', { site: 'skipped' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { suites: 'cancelled' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { database: 'failure' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { 'postgres-tools': 'failure' }), 1],
    ['pull_request', 'full', 'false', full('success'), 1],
    ['pull_request', 'full', 'false', full('skipped', { build: 'failure' }), 1],
    ['pull_request', 'docs', 'false', all('skipped'), 0],
    ['push', 'reused', 'true', all('skipped'), 0],
    ['push', 'reused', 'true', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['push', 'reused', 'true', { ...all('skipped'), suites: { result: 'success' } }, 1],
    ['merge_group', 'reused', 'true', all('skipped'), 1],
    ['pull_request', 'reused', 'false', all('skipped'), 1],
    ['push', 'docs', 'true', all('skipped'), 0],
    ['pull_request', 'status-docs', 'false', all('skipped'), 1],
    ['push', 'docs', 'true', { ...all('skipped'), site: { result: 'success' } }, 1],
    ['pull_request', 'docs', 'false', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['pull_request', '', '', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['pull_request', 'full', 'false', { ...all('skipped'), build: { result: 'cancelled' } }, 1],
    ['pull_request', 'docs', 'false', {}, 1],
    ['pull_request', 'docs', 'false', 'not json', 1],
    ['pull_request', 'docs', 'false', { build: { result: 'success' } }, 1],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', command], {
      env: {
        ...process.env,
        EVENT: event,
        ROUTE: route,
        RELEASE: release,
        NEEDS: typeof needs === 'string' ? needs : JSON.stringify(needs),
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${event}:${route}:${release}:${JSON.stringify(needs)}: ${result.stdout}`);
  }
});
