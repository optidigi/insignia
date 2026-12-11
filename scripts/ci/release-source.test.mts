import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  type Artifact,
  archiveFamilies,
  archiveJobs,
  type Github,
  type Job,
  publicationSource,
  type Run,
  reusableMergeGroup,
} from './release-source.mts';

const repository = 'optidigi/insignia';
const sha = 'a'.repeat(40);
const run = (id: number, changes: Partial<Run> = {}): Run => ({
  id,
  event: 'merge_group',
  head_sha: sha,
  path: '.github/workflows/ci.yml',
  status: 'completed',
  conclusion: 'success',
  created_at: `2026-12-11T10:00:${String(id).padStart(2, '0')}Z`,
  head_repository: { full_name: repository },
  run_attempt: 1,
  ...changes,
});
const archived: Job[] = archiveJobs.map((name) => ({ name, conclusion: 'success' }));
const archives = (id: number, attempt = 1): Artifact[] =>
  archiveFamilies.map((family) => ({ name: `${family}-${id}-${attempt}`, expired: false }));
function github(runs: Run[], jobs: Record<number, Job[]> = {}, artifacts: Record<number, Artifact[]> = {}): Github {
  return {
    runs: async () => runs,
    run: async (id) => runs.find((r) => r.id === id) ?? assert.fail(`unknown run ${id}`),
    jobs: async (id) => jobs[id] ?? archived,
    artifacts: async (id) => artifacts[id] ?? archives(id),
  };
}
const reuse = (runs: Run[], jobs?: Record<number, Job[]>, artifacts?: Record<number, Artifact[]>) =>
  reusableMergeGroup(github(runs, jobs, artifacts), repository, sha, runs).then((source) => source?.id ?? null);

test('a push reuses a successful merge-group run of exactly this commit that kept every archive', async () => {
  assert.equal(await reuse([run(1)]), 1);
  assert.equal(await reuse([run(1), run(3), run(2)]), 3);
  for (const changes of [
    { event: 'push' },
    { event: 'pull_request' },
    { head_sha: 'b'.repeat(40) },
    { path: '.github/workflows/other.yml' },
    { head_repository: { full_name: 'someone/insignia' } },
    { head_repository: null },
    { status: 'in_progress', conclusion: null },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
  ] as Partial<Run>[])
    assert.equal(await reuse([run(1, changes)]), null, JSON.stringify(changes));
});

test('a merge-group run missing an archive job is not reused', async () => {
  assert.equal(await reuse([run(1)], { 1: [] }), null);
  for (const name of archiveJobs) {
    assert.equal(await reuse([run(1)], { 1: archived.filter((job) => job.name !== name) }), null, name);
    const failed = archived.map((job) => (job.name === name ? { name, conclusion: 'failure' } : job));
    assert.equal(await reuse([run(1)], { 1: failed }), null, name);
    // "Re-run failed jobs": a later attempt succeeded.
    assert.equal(await reuse([run(1)], { 1: [...failed, { name, conclusion: 'success' }] }), 1, name);
  }
});

test('an expired or missing archive means the push runs everything again', async () => {
  for (const family of archiveFamilies) {
    const expired = archives(1).map((a) => (a.name.startsWith(`${family}-1-`) ? { ...a, expired: true } : a));
    assert.equal(await reuse([run(1)], {}, { 1: expired }), null, family);
    assert.equal(
      await reuse([run(1)], {}, { 1: archives(1).filter((a) => !a.name.startsWith(`${family}-1-`)) }),
      null,
      family,
    );
  }
  // Another run's archives never count.
  assert.equal(await reuse([run(1)], {}, { 1: archives(2) }), null);
  assert.equal(await reuse([run(1)], {}, { 1: archives(1, 2) }), 1);
});

const push = (id: number, changes: Partial<Run> = {}) => run(id, { event: 'push', ...changes });
const marker = (trigger: number, source: number, attempt = 1): Artifact => ({
  name: `release-source-${trigger}-${attempt}-${source}`,
  expired: false,
});
const publish = (runs: Run[], trigger: number, jobs?: Record<number, Job[]>, artifacts?: Record<number, Artifact[]>) =>
  publicationSource(github(runs, jobs, artifacts), repository, sha, trigger).then((source) => source?.id ?? null);

test('custody publishes exactly the merge-group run a reused push names, and fails if it no longer qualifies', async () => {
  assert.equal(await publish([run(1), push(5)], 5, { 5: [] }, { 5: [marker(5, 1)] }), 1);
  await assert.rejects(publish([run(1), push(5)], 5, { 5: [] }, { 5: [marker(5, 1)], 1: [] }), /no longer qualifies/);
  await assert.rejects(
    publish([run(1, { conclusion: 'failure' }), push(5)], 5, { 5: [] }, { 5: [marker(5, 1)] }),
    /no longer qualifies/,
  );
  await assert.rejects(
    publish([run(1), run(2), push(5)], 5, { 5: [] }, { 5: [marker(5, 1), marker(5, 2)] }),
    /more than one/,
  );
  // A marker of another run is ignored.
  assert.equal(await publish([run(1), push(5)], 5, { 5: [] }, { 5: [marker(4, 1)] }), null);
});

test('only the triggering attempt of the push run names its source', async () => {
  // Attempt 1 reused merge group 1; days later its archives expired and attempt 2 ran everything itself.
  const expired = { 1: archives(1).map((a) => ({ ...a, expired: true })) };
  assert.equal(
    await publish(
      [run(1), push(5, { run_attempt: 2 })],
      5,
      {},
      { ...expired, 5: [marker(5, 1, 1), ...archives(5, 2)] },
    ),
    5,
  );
  // Markers of two attempts: the triggering (latest) attempt's wins.
  assert.equal(
    await publish(
      [run(1), run(2), push(5, { run_attempt: 2 })],
      5,
      { 5: [] },
      { 5: [marker(5, 1, 1), marker(5, 2, 2)] },
    ),
    2,
  );
  // A marker of a later attempt than the triggering one is ignored too.
  assert.equal(await publish([run(1), push(5)], 5, { 5: [] }, { 5: [marker(5, 1, 2)] }), null);
});

test('without a marker custody publishes the push run itself, nothing for a docs route, and fails otherwise', async () => {
  assert.equal(await publish([push(5)], 5), 5);
  assert.equal(await publish([push(5)], 5, { 5: [] }, { 5: [] }), null);
  await assert.rejects(publish([push(5)], 5, {}, { 5: [] }), /do not all qualify/);
  await assert.rejects(publish([push(5)], 5, { 5: archived.slice(1) }), /do not all qualify/);
  await assert.rejects(publish([run(5)], 5), /not a successful push/);
  await assert.rejects(publish([push(5, { head_sha: 'b'.repeat(40) })], 5), /not a successful push/);
});

test('ci.yml and images.yml use this rule and name every archive job and family', () => {
  const root = resolve(import.meta.dirname, '../..');
  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const names = [...ci.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1]);
  for (const name of archiveJobs) assert.ok(names.includes(name), name);
  for (const family of archiveFamilies) {
    assert.ok(ci.includes(`name: ${family}-\${{ github.run_id }}-\${{ github.run_attempt }}\n`), family);
    assert.ok(images.includes(family), family);
  }
  assert.match(ci, /node scripts\/ci\/release-source\.mts --sha "\$GITHUB_SHA" --reuse --wait \d+/);
  assert.match(
    ci,
    /name: release-source-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}-\$\{\{ steps\.route\.outputs\.source \}\}\n/,
  );
  assert.match(images, /node scripts\/ci\/release-source\.mts --sha "\$SOURCE_SHA" --trigger "\$RUN_ID"/);
});
