// #656 slice O3: the work before the durable publish command. Reads with no effect (the Partner
// subscription read, and each preview image's read and inspection) run alongside the fresh staff
// exchange; every effect still waits for that exchange and the eligibility decision, and every gate
// answers as before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { Pool } from 'pg';
import {
  database,
  firstPublication,
  latencyMs,
  PRODUCTION_ROUND_MS,
  type PreCommandModel,
  STAGING_PRE_COMMAND,
} from './support/publication-latency.mts';

const options = { skip: !database, timeout: 120000 };
const READS_AHEAD = ['subscription read', 'preview product read', 'product image read', 'inspection'];

async function withCore(run: (core: DurableCore) => Promise<void>) {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    await run(core);
  } finally {
    await core.close();
  }
}
type Fixture = Awaited<ReturnType<typeof firstPublication>>;
async function fixture(core: DurableCore, model: Partial<PreCommandModel> = {}) {
  return firstPublication(core, { preCommand: { ...STAGING_PRE_COMMAND, ...model } });
}
const freshAt = (f: Fixture) => {
  const at = f.events.find((event) => event.label === 'fresh authenticated')?.at;
  assert.ok(at !== undefined, 'the fresh exchange ran');
  return at;
};
/** No preview row, claim or object, no preparation, no durable command or publication. */
async function assertNoEffect(core: DurableCore, f: Fixture) {
  assert.deepEqual(f.effects, []);
  assert.equal(f.preparations(), 0);
  assert.equal(await core.configs.getCurrentPublication(f.shopId, f.configId), null);
  assert.equal((await core.configs.getConfig(f.shopId, f.configId))?.effectiveRevisionId ?? null, null);
  assert.equal((f.calls.get('product status write') ?? 0) + (f.calls.get('metafield write') ?? 0), 0);
}
/** The answer came after every read it started had settled: none starts later. */
async function assertSettled(f: Fixture) {
  const started = f.events.length;
  await new Promise((resolve) => setTimeout(resolve, 3 * latencyMs));
  assert.equal(f.events.length, started, JSON.stringify(f.events.slice(started)));
}

test(
  '#656 O3: the subscription and preview reads run alongside the fresh staff exchange; effects wait for it',
  options,
  async (t) =>
    withCore(async (core) => {
      const f = await fixture(core);
      const response = await f.publish('m5-656-o3-pre-command');
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal((await response.json()).state, 'ACTIVE');
      const [timing] = f.timings;
      const command = timing?.spans.find((span) => span.stage === 'command');
      assert.ok(command);
      const m = STAGING_PRE_COMMAND;
      // Before O3 each ran after the last: the exchange, the subscription read (the currency read beside it),
      // then capture's product read, image read, inspection and its two stored objects.
      const serial = m.authenticationRounds + m.subscriptionRounds + 2 + m.inspectionRounds + 2;
      // Now the reads overlap the exchange; the currency read and the stored objects remain after it.
      const overlapped = Math.max(m.authenticationRounds, m.subscriptionRounds, 2 + m.inspectionRounds) + 1 + 2;
      t.diagnostic(
        `pre-command ${command.offsetMs} ms at ${latencyMs} ms a round: ${overlapped} serial rounds, was ${serial}; ` +
          `at production's ~${PRODUCTION_ROUND_MS} ms a round ${overlapped * PRODUCTION_ROUND_MS} ms, was ${serial * PRODUCTION_ROUND_MS} ms`,
      );
      // Two rounds of slack for the database work in between.
      assert.ok(command.offsetMs < (overlapped + 2) * latencyMs, `${command.offsetMs} ms`);
      // Every read ahead started before the exchange ended; nothing with an effect did.
      const confirmed = freshAt(f);
      for (const label of READS_AHEAD) {
        const reads = f.events.filter((event) => event.label === label);
        assert.ok(reads.length > 0, label);
        assert.ok(
          reads.every((event) => event.at < confirmed),
          `${label} ${JSON.stringify(reads)} ${confirmed}`,
        );
      }
      assert.ok(f.effects.length > 0);
      assert.ok(
        f.effects.every((entry) => entry.at >= confirmed),
        JSON.stringify(f.effects),
      );
      // Capture used what was read ahead, and read nothing again.
      assert.equal(f.calls.get('preview product read'), 1);
      assert.equal(f.calls.get('product image read'), 1);
      assert.equal(f.calls.get('inspection'), m.inspectionRounds);
      assert.equal(f.calls.get('preview object write'), 2);
      assert.equal(f.preparations(), 1);
    }),
);

test(
  '#656 O3: a refused, permission-less or failed fresh exchange answers as before, with no effect',
  options,
  async () =>
    withCore(async (core) => {
      const cases = [
        ['refuse', 401, { error: 'Authentication required' }],
        ['no-edit', 403, { error: 'Edit permission required', code: 'EDIT_PERMISSION_REQUIRED' }],
        ['unavailable', 503, { error: 'Authentication unavailable' }],
      ] as const;
      for (const [answer, status, body] of cases) {
        // Also when what was read ahead would refuse or fail: the exchange answers first.
        for (const failing of [false, true]) {
          // A quick exchange: reads ahead are still running when it answers, and the answer waits for them.
          const f = await fixture(core, {
            authenticationRounds: 1,
            fresh: () => answer,
            ...(failing ? { subscriptionFails: () => true, inspectedWidth: () => 801 } : {}),
          });
          if (failing) f.setDenials(1);
          const response = await f.publish(`m5-656-o3-${answer}-${failing}`);
          assert.equal(response.status, status, `${answer} ${failing}`);
          assert.deepEqual(await response.json(), body);
          assert.equal(f.timings.at(-1)?.outcome, 'refused');
          await assertNoEffect(core, f);
          await assertSettled(f);
        }
      }
    }),
);

test(
  '#656 O3: an ineligible publish answers 422 with no effect, after the exchange and before capture',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      f.setDenials(1);
      const response = await f.publish('m5-656-o3-ineligible');
      assert.equal(response.status, 422);
      assert.deepEqual(await response.json(), {
        kind: 'invalid',
        code: 'PLAN_FEATURE_REQUIRED',
        noEffect: true,
        message: 'Synthetic subscription lapsed',
      });
      await assertNoEffect(core, f);
      // The previews were only read ahead, never captured.
      assert.equal(f.calls.get('preview product read'), 1);
      await assertSettled(f);

      // An ineligible publish whose preview would also fail is still refused for eligibility.
      const both = await fixture(core, { inspectedWidth: () => 801 });
      both.setDenials(1);
      const refused = await both.publish('m5-656-o3-ineligible-preview');
      assert.equal(refused.status, 422);
      assert.equal((await refused.json()).code, 'PLAN_FEATURE_REQUIRED');
      await assertNoEffect(core, both);
    }),
);

test(
  '#656 O3: a failed subscription read ahead is read again; a lasting failure is refused as before',
  options,
  async () =>
    withCore(async (core) => {
      let failures = 1;
      const once = await fixture(core, { subscriptionFails: () => failures-- > 0 });
      const accepted = await once.publish('m5-656-o3-read-again');
      assert.equal(accepted.status, 202, await accepted.clone().text());
      assert.equal((await accepted.json()).state, 'ACTIVE');

      const lasting = await fixture(core, { subscriptionFails: () => true });
      const refused = await lasting.publish('m5-656-o3-entitlement-unavailable');
      assert.equal(refused.status, 422);
      assert.deepEqual(await refused.json(), {
        kind: 'invalid',
        code: 'PLAN_FEATURE_REQUIRED',
        noEffect: true,
        message: 'Entitlement unavailable',
      });
      await assertNoEffect(core, lasting);
    }),
);

test(
  '#656 O3: a preview that fails ahead fails capture as before, before preparation and the command',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core, { inspectedWidth: () => 801 });
      const response = await f.publish('m5-656-o3-preview');
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'Admin service unavailable' });
      assert.equal(f.timings.at(-1)?.outcome, 'failure');
      // Capture read and inspected again itself, and stopped before storing anything.
      assert.equal(f.calls.get('inspection'), 2 * STAGING_PRE_COMMAND.inspectionRounds);
      await assertNoEffect(core, f);
      await assertSettled(f);
    }),
);

test('#656 O3: reads ahead for another installation or draft version are not used', options, async () =>
  withCore(async (core) => {
    for (const [other, installationGeneration, draftVersion] of [
      ['installation', '2', '1'],
      ['draft', '1', '2'],
    ] as const) {
      const f = await fixture(core);
      const actor = f.actor();
      const key = `m5-656-o3-other-${other}`;
      const ahead = f.configs.readAhead({ ...actor, installationGeneration }, f.productGid, {
        configId: f.configId,
        draftVersion,
        idempotencyKey: key,
      });
      await ahead.settled;
      const reads = f.calls.get('subscription read') ?? 0;
      const previews = f.calls.get('preview product read') ?? 0;
      const outcome = await f.configs.publish(actor, f.productGid, {
        configId: f.configId,
        draftVersion: '1',
        idempotencyKey: key,
        readAhead: ahead,
      });
      assert.equal(outcome.kind, 'accepted', JSON.stringify(outcome));
      // The decision read the subscription again, and capture read its image itself.
      assert.ok((f.calls.get('subscription read') ?? 0) > reads, other);
      assert.equal(f.calls.get('preview product read'), previews + 1, other);
    }
  }),
);
