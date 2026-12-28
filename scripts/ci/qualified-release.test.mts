import assert from 'node:assert/strict';
import test from 'node:test';
import { qualify } from './qualified-release.mts';

const sha = 'a'.repeat(40);
const images = ['ghcr.io/owner/web', 'ghcr.io/owner/site'];
const released = images.map((image, index) => image + '@sha256:' + String(index).repeat(64));
function fixture() {
  const repository = 'owner/project';
  const green = { status: 'completed', conclusion: 'success' };
  const ci = {
    ...green,
    id: 21,
    run_attempt: 2,
    head_sha: sha,
    head_branch: 'main',
    event: 'push',
    head_repository: { full_name: repository },
    path: '.github/workflows/ci.yml',
    created_at: '2026-01-01T00:00:00Z',
  };
  const pub = {
    ...ci,
    id: 22,
    head_sha: 'b'.repeat(40),
    event: 'workflow_run',
    path: '.github/workflows/images.yml',
    display_title: 'Publish images from ci run 21',
  };
  const jobs: Record<number, string[]> = {
    21: [
      'ci',
      'Route and build',
      'Runtime / qualification',
      'Runtime / release packages and images',
      'Runtime / web and worker images',
      'Runtime / site image',
      'Durable core / database',
      'Durable core / restore rehearsals',
    ],
    22: ['images', 'main'],
  };
  const receipt = {
    version: 1,
    sha,
    ci: '21',
    attempt: '2',
    source: '21',
    sourceAttempt: '2',
    publication: '22',
    publicationAttempt: '2',
    digests: [...released],
  };
  return {
    repository,
    sha,
    images,
    released,
    ci,
    pub,
    receipt,
    jobs,
    workflow: 'images.yml',
    runs: (file: string) => (file === 'ci.yml' ? [ci] : [pub]),
    run: (id: string | number) => (Number(id) === 21 ? ci : pub),
    listJobs: (id: number) => (jobs[id] ?? []).map((name) => ({ name, ...green })),
    download: () => receipt,
  };
}
test('promote only the complete published set for the selected main push', () => {
  const data = fixture();
  assert.equal(qualify(data).publication, '22');
  data.receipt.digests.pop();
  assert.throws(() => qualify(data));
});

test('reject stale, unrelated, incomplete, failed or changed evidence', () => {
  const changes: ((data: ReturnType<typeof fixture>) => void)[] = [
    (data) => {
      data.ci.status = 'in_progress';
    },
    (data) => {
      data.ci.conclusion = 'cancelled';
    },
    (data) => {
      data.ci.path = '.github/workflows/other.yml';
    },
    (data) => {
      data.ci.head_sha = 'f'.repeat(40);
    },
    (data) => {
      data.ci.event = 'pull_request';
    },
    (data) => {
      data.ci.run_attempt++;
    },
    (data) => {
      data.pub.run_attempt++;
    },
    (data) => {
      data.pub.conclusion = 'failure';
    },
    (data) => {
      data.pub.display_title += '1';
    },
    (data) => {
      data.jobs[21]?.shift();
    },
    (data) => {
      data.jobs[22]?.shift();
    },
    (data) => {
      data.receipt.digests[0] = images[0] + '@sha256:' + 'f'.repeat(64);
    },
    (data) => {
      data.receipt.sha = 'b'.repeat(40);
    },
    (data) => {
      data.receipt.publication = '23';
    },
    (data) => {
      data.listJobs = (id) =>
        (data.jobs[id] ?? []).map((name) => ({ name, status: 'completed', conclusion: 'skipped' }));
    },
    (data) => {
      data.download = () => {
        throw new Error('expired');
      };
    },
  ];
  for (const change of changes) {
    const data = fixture();
    change(data);
    assert.throws(() => qualify(data), String(change));
  }
});

test('a reused push must still have successful archives from the exact merge group attempt', () => {
  const data = fixture();
  const group = { ...data.ci, id: 20, event: 'merge_group' };
  const lookup = data.run;
  data.run = (id) => (Number(id) === 20 ? group : lookup(id));
  data.jobs[20] = data.jobs[21] ?? [];
  data.jobs[21] = ['ci', 'Route and build'];
  data.receipt.source = '20';
  assert.equal(qualify(data).source, '20');
  let reads = 0;
  data.run = (id) =>
    Number(id) === 20 && ++reads > 1 ? { ...group, run_attempt: 3 } : Number(id) === 20 ? group : lookup(id);
  assert.throws(() => qualify(data));
  group.run_attempt++;
  assert.throws(() => qualify(data));
});
