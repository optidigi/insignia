import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicationTimingDiagnostic } from '@insignia/observability';
import { publicationCall, publicationStage, timePublication } from '../../src/server/admin/publication-timing.ts';

function clock() {
  let at = 1000;
  return { now: () => at, advance: (ms: number) => (at += ms) };
}

test('publish timing nests spans in call order and reports integer milliseconds once', async () => {
  const time = clock();
  const reports: PublicationTimingDiagnostic[] = [];
  const result = await timePublication(
    async () => {
      time.advance(5);
      await publicationStage('preparation', async () => {
        time.advance(2);
        await publicationStage('release-collect', async () => time.advance(4.7));
      });
      await publicationStage('command', async () => time.advance(1));
      return 'done';
    },
    () => ({ outcome: 'accepted', state: 'ACTIVE' }),
    (timing) => reports.push(timing),
    time.now,
  );
  assert.equal(result, 'done');
  assert.equal(reports.length, 1);
  const [timing] = reports;
  assert.match(timing?.correlationId ?? '', /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...timing, correlationId: undefined },
    {
      correlationId: undefined,
      outcome: 'accepted',
      state: 'ACTIVE',
      totalMs: 12,
      truncated: false,
      spans: [
        { id: 1, parentId: null, stage: 'preparation', offsetMs: 5, durationMs: 6, outcome: 'success' },
        { id: 2, parentId: 1, stage: 'release-collect', offsetMs: 7, durationMs: 4, outcome: 'success' },
        { id: 3, parentId: null, stage: 'command', offsetMs: 11, durationMs: 1, outcome: 'success' },
      ],
    },
  );
});

test('a failing publish rethrows its own error; a throwing report never changes the result', async () => {
  const time = clock();
  const failure = new Error('provider unavailable');
  const reports: PublicationTimingDiagnostic[] = [];
  let pending: Promise<unknown> | undefined;
  await assert.rejects(
    timePublication(
      async () => {
        // A started sibling still running when the request fails is reported as unfinished.
        pending = publicationStage('eligibility', () => new Promise((resolve) => setTimeout(resolve, 5)));
        time.advance(3);
        await publicationStage('command', async () => {
          throw failure;
        });
      },
      (settled) => {
        assert.equal('error' in settled && settled.error, failure);
        return { outcome: 'failure' };
      },
      (timing) => reports.push(timing),
      time.now,
    ),
    (error) => error === failure,
  );
  await pending;
  assert.deepEqual(
    reports[0]?.spans.map((span) => [span.stage, span.outcome, span.durationMs]),
    [
      ['eligibility', 'unfinished', 3],
      ['command', 'failure', 0],
    ],
  );
  const value = await timePublication(
    async () => 'kept',
    () => ({ outcome: 'accepted' }),
    () => {
      throw new Error('logger down');
    },
  );
  assert.equal(value, 'kept');
});

test('without a reporter, or outside a publish request, stages only run their work', async () => {
  assert.equal(await publicationStage('command', async () => 7), 7);
  assert.equal(
    await timePublication(
      async () => publicationStage('command', async () => 8),
      () => ({ outcome: 'accepted' }),
      undefined,
    ),
    8,
  );
});

test('more than 64 spans are dropped and flagged as truncated', async () => {
  const reports: PublicationTimingDiagnostic[] = [];
  await timePublication(
    async () => {
      for (let i = 0; i < 70; i++) await publicationStage('publication-advance', async () => undefined);
    },
    () => ({ outcome: 'accepted' }),
    (timing) => reports.push(timing),
  );
  assert.equal(reports[0]?.spans.length, 64);
  assert.equal(reports[0]?.truncated, true);
});

test('#656 O4: Shopify calls are summed by kind in a fixed-size summary; a status write is also a span', async () => {
  const time = clock();
  const reports: PublicationTimingDiagnostic[] = [];
  await timePublication(
    async () => {
      await publicationStage('activation-advance', async () => {
        await publicationCall('availability-read', async () => time.advance(120));
        await publicationCall('status-write', async () => time.advance(700));
        await publicationCall('availability-readback', async () => time.advance(200));
      });
      await publicationStage('publication-advance', async () => {
        // Overlapping calls each count their own time (started 50 ms apart on this clock, all ending together):
        // the summary can exceed wall time.
        await Promise.all([1, 2, 3].map(() => publicationCall('field-read', async () => time.advance(50))));
        await publicationCall('field-write', async () => {
          time.advance(90);
          throw new Error('synthetic write failure');
        }).catch(() => undefined);
        for (let i = 0; i < 100; i++) await publicationCall('field-read', async () => undefined);
      });
    },
    () => ({ outcome: 'accepted' }),
    (timing) => reports.push(timing),
    time.now,
  );
  const [timing] = reports;
  assert.deepEqual(
    timing?.spans.map((span) => [span.id, span.parentId, span.stage, span.durationMs]),
    [
      [1, null, 'activation-advance', 1020],
      [2, 1, 'status-write', 700],
      [3, null, 'publication-advance', 240],
    ],
  );
  assert.deepEqual(timing?.calls, [
    { kind: 'availability-read', count: 1, totalMs: 120, maxMs: 120, failures: 0 },
    { kind: 'availability-readback', count: 1, totalMs: 200, maxMs: 200, failures: 0 },
    { kind: 'status-write', count: 1, totalMs: 700, maxMs: 700, failures: 0 },
    { kind: 'field-read', count: 103, totalMs: 300, maxMs: 150, failures: 0 },
    { kind: 'field-write', count: 1, totalMs: 90, maxMs: 90, failures: 1 },
  ]);
  // A request with no counted call has no summary; outside a request a call only runs.
  const plain: PublicationTimingDiagnostic[] = [];
  await timePublication(
    async () => undefined,
    () => ({ outcome: 'accepted' }),
    (t) => plain.push(t),
  );
  assert.equal(plain[0]?.calls, undefined);
  assert.equal(await publicationCall('field-read', async () => 9), 9);
});
