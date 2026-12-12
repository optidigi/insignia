import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { PUBLICATION_RELEASE_REFRESH_INTERVAL_MS } from '../../src/server/admin/publication-release.ts';
import {
  database,
  firstPublication,
  type ReleaseModel,
  releaseModel,
  writesSoFar,
} from './support/publication-latency.mts';

async function measuredPublication(core: DurableCore, config: ReleaseModel) {
  const release = releaseModel(config);
  try {
    const f = await firstPublication(core, { release });
    const run = async (key: string) => {
      const started = release.clock();
      const before = {
        ...release.stats,
        waits: [...release.stats.waits],
        collectedBy: [...release.stats.collectedBy],
        backgroundStarts: [...release.stats.backgroundStarts],
      };
      const rounds = f.rounds();
      const steps = f.steps.length;
      const response = await f.publish(key);
      const body = await response.json();
      return {
        status: response.status,
        state: body.state as string | undefined,
        kind: body.kind as string,
        ms: Math.round(release.clock() - started),
        rounds: f.rounds() - rounds,
        synchronousCollections: release.stats.synchronous - before.synchronous,
        backgroundCollections: release.stats.background - before.background,
        releaseWaitMs: Math.round(release.stats.waitMs - before.waitMs),
        stepWaitsMs: release.stats.waits.slice(before.waits.length),
        collectedBy: release.stats.collectedBy.slice(before.collectedBy.length),
        backgroundStartsMs: release.stats.backgroundStarts
          .slice(before.backgroundStarts.length)
          .map((at) => Math.round(at - started)),
        checks: release.stats.checks - before.checks,
        refusedWrites: release.stats.refusedWrites - before.refusedWrites,
        refusedWithinLead: release.stats.refusedWithinLead - before.refusedWithinLead,
        steps: f.steps.length - steps,
        timing: f.timings.at(-1),
      };
    };
    const first = await run('d3-first');
    // Republish: the same merchant publishes again right away (a new request on a fresh record).
    const again = await run('d3-again');
    return { first, again, maxConcurrent: release.stats.maxConcurrent };
  } finally {
    release.close();
  }
}

test('decision 3: a publish keeps its release record fresh in the background instead of collecting on its steps', {
  skip: !database,
  timeout: 300000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    for (const [scenario, recordAgeMs] of [
      ['cold (no record)', null],
      ['aging record (20 s old)', 20_000],
    ] as const) {
      const [before, after] = [
        await measuredPublication(core, { background: false, recordAgeMs }),
        await measuredPublication(core, { background: true, recordAgeMs }),
      ];
      for (const [label, result] of [
        ['before', before],
        ['after', after],
      ] as const)
        for (const [request, value] of [
          ['first', result.first],
          ['republish', result.again],
        ] as const) {
          const { timing, ...shown } = value;
          t.diagnostic(`${scenario} ${label} ${request} ${JSON.stringify({ ...shown, outcome: timing?.outcome })}`);
        }
      // Today a step collects on the request path: preparation without a record, a later step once it lapses.
      assert.ok(before.first.synchronousCollections >= 1);
      for (const value of [after.first, after.again]) {
        // Most collections run in the background. Under load a step can still reach a lapsed record before the
        // deferred refresh starts (or within the per-shop 25 s interval) and collect once itself, as today.
        assert.ok(value.synchronousCollections <= 1, JSON.stringify(value));
        // Timing spans are still emitted for every request.
        assert.ok(value.timing && value.timing.spans.length > 0, JSON.stringify(value));
        // A step reuses a record only while it stays fresh for PUBLICATION_STEP_RELEASE_LEAD_MS, so no
        // write is refused within that long of its step's release check, however slow the runner.
        assert.equal(value.refusedWithinLead, 0, JSON.stringify(value));
        // Not asserted: the outcome. This harness runs its virtual clock 3.5x faster than real time at
        // the default latency, so on a loaded runner a step's database work can stretch it past the
        // lead (production's largest step is 4.6 s) and see its write refused (`refusedWrites`), then
        // either recover on a fresh record (ACTIVE) or fail without effect (503).
        // Preparation and every advance still check their own record.
        if (value.state === 'ACTIVE') {
          assert.equal(value.checks, value.steps + 1);
          assert.ok(value.timing?.spans.some((span) => span.stage === 'preparation'));
        }
      }
      assert.equal(after.maxConcurrent, 1, 'never more than one collection per shop');
      // The first publish's collection always runs in the background: at begin without a record, and
      // just past 22 s of age for the aging one, so before it lapses (a refresh run any earlier would
      // find nothing to collect yet use up the shop's 25 s interval: the CI flake of 24-25 Nov).
      assert.ok(after.first.backgroundCollections >= 1, JSON.stringify(after.first));
      // The refresh moves collection off the request path in aggregate; exact counts depend on runner timing.
      assert.ok(
        after.first.synchronousCollections + after.again.synchronousCollections <
          before.first.synchronousCollections + before.again.synchronousCollections ||
          after.first.releaseWaitMs + after.again.releaseWaitMs <=
            before.first.releaseWaitMs + before.again.releaseWaitMs,
        JSON.stringify({ before, after }, (key, value) => (key === 'timing' ? undefined : value)),
      );
    }
  } finally {
    await core.close();
  }
});

test('decision 3: a background refresh that fails leaves the publish to collect on its step, as today', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    // Steps stop reusing the record 3 s in; the background refresh, started at begin, stops without one.
    const { first, maxConcurrent } = await measuredPublication(core, {
      background: true,
      recordAgeMs: 20_000,
      failing: (collection) => collection === 1,
    });
    assert.equal(maxConcurrent, 1);
    // The failed refresh started near begin (within 5 s virtual, allowing a loaded runner). Any later
    // one (the routine refresh of the record a step collected) started no sooner than the 15 s publish
    // interval after it, on the same virtual clock (less 1 s for the async steps between the refresh's
    // start and its collector call on a loaded runner).
    assert.ok((first.backgroundStartsMs[0] ?? Number.POSITIVE_INFINITY) < 5_000, JSON.stringify(first));
    for (let i = 1; i < first.backgroundStartsMs.length; i++)
      assert.ok(
        (first.backgroundStartsMs[i] ?? 0) - (first.backgroundStartsMs[i - 1] ?? 0) >=
          PUBLICATION_RELEASE_REFRESH_INTERVAL_MS - 1_000,
        JSON.stringify(first.backgroundStartsMs),
      );
    // A step never starts on a record that lapses within the step lead (see the measurement test).
    assert.equal(first.refusedWithinLead, 0, JSON.stringify(first));
    if (first.refusedWrites > 0) {
      // Only a step the loaded runner stretched past the lead (virtual clock 3.5x real time) can see its
      // write refused; it either recovers on a fresh record and the publish reaches ACTIVE, or it fails
      // without effect (503).
      assert.ok((first.status === 202 && first.state === 'ACTIVE') || first.status === 503, JSON.stringify(first));
      return;
    }
    assert.deepEqual([first.status, first.state], [202, 'ACTIVE'], JSON.stringify(first));
    // Exactly one check collected, once: the first step that found the record within its lead of lapsing.
    assert.deepEqual(
      first.collectedBy.filter((count) => count > 0),
      [1],
      JSON.stringify(first.collectedBy),
    );
  } finally {
    await core.close();
  }
});

test('decision 3: a cold publish whose background collection fails collects once on its own step and reaches ACTIVE', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    // No record: the refresh starts collecting at begin and preparation joins it; it stops without one.
    const { first, maxConcurrent } = await measuredPublication(core, {
      background: true,
      recordAgeMs: null,
      failing: (collection) => collection === 1,
    });
    assert.deepEqual([first.status, first.state], [202, 'ACTIVE'], JSON.stringify(first));
    // The failed collection started near begin; the routine refresh of the record preparation collected
    // starts once that record is 17 s old, at least the 15 s interval later, on the same virtual clock.
    assert.ok(
      (first.backgroundStartsMs[0] ?? Number.POSITIVE_INFINITY) < 5_000,
      JSON.stringify(first.backgroundStartsMs),
    );
    for (let i = 1; i < first.backgroundStartsMs.length; i++)
      assert.ok(
        (first.backgroundStartsMs[i] ?? 0) - (first.backgroundStartsMs[i - 1] ?? 0) >=
          PUBLICATION_RELEASE_REFRESH_INTERVAL_MS - 1_000,
        JSON.stringify(first.backgroundStartsMs),
      );
    // Preparation collected exactly once, after the collection it joined failed.
    assert.equal(first.collectedBy[0], 1, JSON.stringify(first.collectedBy));
    // A later step collects (once) only if a loaded runner delays that routine refresh past the 23 s at
    // which steps stop reusing the record; preparation's never runs twice.
    assert.ok(
      first.collectedBy.slice(1).reduce((sum, count) => sum + count, 0) <= 1,
      JSON.stringify(first.collectedBy),
    );
    assert.equal(maxConcurrent, 1);
  } finally {
    await core.close();
  }
});

test('decision 3: without any record the publish still fails closed before a provider write', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    for (const background of [false, true]) {
      const release = releaseModel({ background, recordAgeMs: null, failing: () => true });
      try {
        const f = await firstPublication(core, { release });
        const response = await f.publish('d3-unavailable');
        assert.equal(response.status, 422, await response.clone().text());
        assert.equal((await response.json()).code, 'PUBLICATION_UNAVAILABLE');
        assert.equal(writesSoFar(f), 0);
      } finally {
        release.close();
      }
    }
  } finally {
    await core.close();
  }
});
