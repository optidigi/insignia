// #656 slice O3: the work before the durable publish command. Reads with no effect (the Partner
// subscription read, and each preview image's read and inspection) run alongside the fresh staff
// exchange; every effect still waits for that exchange and the eligibility decision, and every gate
// answers as before.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
      // Halfway between the overlapped and serial times: fails if the overlap is lost, with room for runner
      // jitter (#926 CI took 1041 ms). The harness's round count is not used here: the concurrent read
      // chains drift apart behind their database work and split rounds.
      assert.ok(command.offsetMs < ((overlapped + serial) / 2) * latencyMs, `${command.offsetMs} ms`);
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

test(
  '#656 O3: reads ahead for another installation, product, config or draft version are not used',
  options,
  async () =>
    withCore(async (core) => {
      for (const other of ['installation', 'product', 'config', 'draft'] as const) {
        const f = await fixture(core);
        const actor = f.actor();
        const key = `m5-656-o3-other-${other}`;
        const ahead = f.configs.readAhead(
          { ...actor, installationGeneration: other === 'installation' ? '2' : actor.installationGeneration },
          other === 'product' ? 'gid://shopify/Product/43' : f.productGid,
          {
            configId: other === 'config' ? randomUUID() : f.configId,
            draftVersion: other === 'draft' ? '2' : '1',
            idempotencyKey: key,
          },
        );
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

test('#656 O3: a staff member without edit permission reads nothing ahead', options, async () =>
  withCore(async (core) => {
    const f = await fixture(core, { fresh: () => 'no-edit' });
    const noEdit = () => {
      for (const label of READS_AHEAD) assert.equal(f.events.filter((event) => event.label === label).length, 0, label);
      assert.equal(f.previewRowReads(), 0);
    };
    // The read-ahead itself starts nothing for such an actor.
    const ahead = f.configs.readAhead({ ...f.actor(), canEdit: false }, f.productGid, {
      configId: f.configId,
      draftVersion: '1',
      idempotencyKey: 'm5-656-o3-no-edit-ahead',
    });
    await ahead.settled;
    assert.equal(await ahead.eligibility, null);
    assert.equal(await ahead.previews, null);
    noEdit();
    // The route refuses such a staff member before its exchange.
    f.session({ canEdit: false });
    const response = await f.publish('m5-656-o3-route-no-edit');
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'EDIT_PERMISSION_REQUIRED');
    noEdit();
    await assertNoEffect(core, f);
  }),
);

test(
  '#656 O3: a refused exchange stops the preview reads ahead: the image read is aborted, nothing inspected',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core, { authenticationRounds: 1, fresh: () => 'refuse', imageReadRounds: 6 });
      const response = await f.publish('m5-656-o3-refused-abort');
      assert.equal(response.status, 401);
      assert.ok(f.events.some((event) => event.label === 'product image read aborted'));
      assert.equal(f.calls.get('inspection') ?? 0, 0);
      await assertNoEffect(core, f);
      await assertSettled(f);
    }),
);

test(
  '#656 O3: a publish that ends before capture stops the preview reads ahead, and answers once they settle',
  options,
  async () =>
    withCore(async (core) => {
      // The image read is still running at the denial: it is aborted and nothing is inspected.
      const reading = await fixture(core, { imageReadRounds: 8 });
      reading.setDenials(1);
      const denied = await reading.publish('m5-656-o3-ineligible-abort');
      assert.equal(denied.status, 422);
      assert.ok(reading.events.some((event) => event.label === 'product image read aborted'));
      assert.equal(reading.calls.get('inspection') ?? 0, 0);
      await assertNoEffect(core, reading);
      await assertSettled(reading);

      // An inspection already sent is never cut short (the host keeps its decoder until it settles): the
      // answer waits for it, so it does not outlive the request.
      const inspecting = await fixture(core, { inspectionRounds: 10 });
      inspecting.setDenials(1);
      const refused = await inspecting.publish('m5-656-o3-ineligible-inspecting');
      assert.equal(refused.status, 422);
      assert.equal(inspecting.calls.get('inspection'), 10);
      await assertNoEffect(core, inspecting);
      await assertSettled(inspecting);
    }),
);

test(
  '#656 O3: a replay reads no preview ahead, and its post-command decision reads the subscription afresh',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      const key = 'm5-656-o3-replay';
      const first = await f.publish(key);
      assert.equal(first.status, 202, await first.clone().text());
      const rowReads = f.previewRowReads();
      const imageReads = f.calls.get('product image read');
      const mark = f.events.length;
      const replay = await f.publish(key);
      assert.equal(replay.status, 202, await replay.clone().text());
      assert.equal((await replay.json()).state, 'ACTIVE');
      // The recorded command captures nothing: the read-ahead did not even look up its preview rows.
      assert.equal(f.previewRowReads(), rowReads);
      assert.equal(f.calls.get('product image read'), imageReads);
      // The read ahead of the subscription is not a post-command decision's: that one reads after the exchange.
      const events = f.events.slice(mark);
      const confirmed = events.find((event) => event.label === 'fresh authenticated')?.at;
      assert.ok(confirmed !== undefined);
      assert.ok(
        events.some((event) => event.label === 'subscription read' && event.at > confirmed),
        JSON.stringify(events),
      );
    }),
);

test(
  '#656 O3: a replay makes exactly one Partner read: the read-ahead reads none for a recorded command',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      const key = 'm5-656-o3-replay-partner';
      const first = await f.publish(key);
      assert.equal(first.status, 202, await first.clone().text());
      const reads = f.calls.get('subscription read') ?? 0;
      const replay = await f.publish(key);
      assert.equal(replay.status, 202, await replay.clone().text());
      assert.equal((await replay.json()).state, 'ACTIVE');
      await assertSettled(f);
      // One Partner read is `subscriptionRounds` rounds: the post-command decision's own.
      assert.equal((f.calls.get('subscription read') ?? 0) - reads, STAGING_PRE_COMMAND.subscriptionRounds);
    }),
);

test(
  '#656 O4: a new command makes exactly one Partner read: its post-command decision uses the read ahead',
  options,
  async (t) =>
    withCore(async (core) => {
      // A saved draft carries editor labels; the immutable revision the post-command decision checks does not,
      // so the two decisions are for different drafts. Before O4 the second one missed the reuse and read again.
      const f = await firstPublication(core, { preCommand: STAGING_PRE_COMMAND, labels: true });
      const response = await f.publish('m5-656-o4-one-partner-read');
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal((await response.json()).state, 'ACTIVE');
      await assertSettled(f);
      assert.equal(f.calls.get('subscription read'), STAGING_PRE_COMMAND.subscriptionRounds);
      // The post-command decision waits for no Partner read: its span is local work only.
      const decisions = f.timings[0]?.spans.filter((span) => span.stage === 'eligibility') ?? [];
      t.diagnostic(`eligibility spans ${JSON.stringify(decisions.map((span) => span.durationMs))}`);
      assert.equal(decisions.length, 2);
      assert.ok((decisions[1]?.durationMs ?? Number.POSITIVE_INFINITY) < latencyMs, JSON.stringify(decisions));
    }),
);

test('#656 O4: a denied post-command decision on the read ahead is refused, not reused', options, async () =>
  withCore(async (core) => {
    // The read ahead allows the editable draft, then a decision on the immutable revision denies it.
    let decisions = 0;
    const f = await firstPublication(core, { preCommand: STAGING_PRE_COMMAND, labels: true });
    f.decide((draft) => {
      decisions++;
      return 'labels' in draft ? { allowed: true, reason: null } : { allowed: false, reason: 'Synthetic denial' };
    });
    const response = await f.publish('m5-656-o4-post-command-denial');
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal(decisions, 2);
    assert.equal(f.calls.get('subscription read'), STAGING_PRE_COMMAND.subscriptionRounds);
    assert.equal((f.calls.get('product status write') ?? 0) + (f.calls.get('metafield write') ?? 0), 0);
  }),
);

test(
  '#656 O4: a Free single-product decision is not reused: the post-command decision reads again',
  options,
  async (t) =>
    withCore(async (core) => {
      // Free also depends on the merchant's current product choice, so its pre-command decision is not kept for the
      // command: the post-command decision makes its own Partner read (spec §7.1).
      let decisions = 0;
      const f = await firstPublication(core, { preCommand: STAGING_PRE_COMMAND, labels: true });
      f.decide(() => {
        decisions++;
        return { allowed: true, reason: null, singleProduct: true };
      });
      const response = await f.publish('m5-656-o4-free-single-product');
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal((await response.json()).state, 'ACTIVE');
      await assertSettled(f);
      // The pre-command decision on the read ahead, the post-command decision, and one before each later
      // publication step (a single-product decision is never reused within the request either).
      assert.ok(decisions >= 2, `${decisions}`);
      // Each decision made its own Partner read: none decided on the read ahead after the command.
      assert.equal(f.calls.get('subscription read'), decisions * STAGING_PRE_COMMAND.subscriptionRounds);
      const spans = f.timings[0]?.spans.filter((span) => span.stage === 'eligibility') ?? [];
      t.diagnostic(`eligibility spans ${JSON.stringify(spans.map((span) => span.durationMs))}`);
      // The post-command decision waited for its own Partner read.
      assert.ok(
        (spans[1]?.durationMs ?? 0) >= STAGING_PRE_COMMAND.subscriptionRounds * latencyMs * 0.9,
        JSON.stringify(spans),
      );
    }),
);

test('#656 O3: a resend whose previews were stored before the command reads none of them ahead', options, async () =>
  withCore(async (core) => {
    let resend = true;
    const f = await firstPublication(core, {
      preCommand: STAGING_PRE_COMMAND,
      // The first request stores its previews, then answers resend before the command.
      preparePublication: async () => {
        if (!resend) return { ready: true, reason: null };
        resend = false;
        return { ready: false, reason: null, resend: true };
      },
    });
    const key = 'm5-656-o3-resend-stored';
    const first = await f.publish(key);
    assert.equal(first.status, 202, await first.clone().text());
    assert.equal((await first.json()).kind, 'resend');
    assert.equal(f.calls.get('product image read'), 1);
    const inspections = f.calls.get('inspection');
    const again = await f.publish(key);
    assert.equal(again.status, 202, await again.clone().text());
    assert.equal((await again.json()).state, 'ACTIVE');
    assert.equal(f.calls.get('product image read'), 1);
    assert.equal(f.calls.get('inspection'), inspections);
  }),
);

for (const labels of [false, true])
  test(
    `#656 O3: a decision made with the read-ahead is reused only from when that read started${labels ? ' (O4: so is the read, for another draft)' : ''}`,
    options,
    async (t) =>
      withCore(async (core) => {
        // The clock ends at the real time: stored rows compare their own timestamps with the database's.
        const base = Date.now() - 35_000;
        t.mock.timers.enable({ apis: ['Date'], now: base });
        try {
          const f = await firstPublication(core, {
            preCommand: STAGING_PRE_COMMAND,
            // Without labels the post-command decision is for the same draft, so the decision itself is reused. With
            // them (#656 O4) the immutable revision is another draft: only the read is reused, as old as its start.
            labels,
            // 35 s after the read ahead started, 15 s after its decision.
            preparePublication: async () => {
              t.mock.timers.setTime(base + 35_000);
              return { ready: true, reason: null };
            },
          });
          const actor = f.actor();
          const key = `m5-656-o3-reuse-window-${labels}`;
          const ahead = f.configs.readAhead(actor, f.productGid, {
            configId: f.configId,
            draftVersion: '1',
            idempotencyKey: key,
          });
          await ahead.settled;
          t.mock.timers.setTime(base + 20_000);
          const reads = f.calls.get('subscription read') ?? 0;
          const outcome = await f.configs.publish(actor, f.productGid, {
            configId: f.configId,
            draftVersion: '1',
            idempotencyKey: key,
            readAhead: ahead,
          });
          assert.equal(outcome.kind, 'accepted', JSON.stringify(outcome));
          // The pre-command decision used the read ahead; the post-command one is over 30 s past it, so it read again.
          assert.equal((f.calls.get('subscription read') ?? 0) - reads, STAGING_PRE_COMMAND.subscriptionRounds);
        } finally {
          t.mock.timers.reset();
        }
      }),
  );

test('#656 O3: publish drops a read-ahead for another installation at once', options, async () =>
  withCore(async (core) => {
    let ahead: Awaited<ReturnType<Fixture['configs']['readAhead']>> | undefined;
    let heldAtPreparation: number | undefined;
    const f = await firstPublication(core, {
      preCommand: STAGING_PRE_COMMAND,
      preparePublication: async () => {
        heldAtPreparation = (await ahead?.previews)?.held();
        return { ready: true, reason: null };
      },
    });
    const actor = f.actor();
    const key = 'm5-656-o3-other-installation-dropped';
    ahead = f.configs.readAhead({ ...actor, installationGeneration: '2' }, f.productGid, {
      configId: f.configId,
      draftVersion: '1',
      idempotencyKey: key,
    });
    await ahead.settled;
    assert.equal((await ahead.previews)?.held(), 1, 'its image was read ahead');
    const outcome = await f.configs.publish(actor, f.productGid, {
      configId: f.configId,
      draftVersion: '1',
      idempotencyKey: key,
      readAhead: ahead,
    });
    assert.equal(outcome.kind, 'accepted', JSON.stringify(outcome));
    assert.equal(heldAtPreparation, 0, 'and dropped before capture, not when the request ended');
  }),
);

// #656 S2: a first publication's pre-hold availability snapshot is read alongside the fresh staff exchange too. The
// hold intent uses it only if it is fresh and of the same product and scope; the acquisition still reads the product
// and requires it unchanged before its DRAFT write.
const AVAILABILITY = 'product availability read';
const availabilityReads = (f: Fixture) => f.events.filter((event) => event.label === AVAILABILITY);
const activationSteps = (f: Fixture) => f.steps.filter((entry) => entry.kind === 'activation');

test(
  '#656 S2: the pre-hold snapshot is read alongside the fresh exchange; the hold intent does not read it again',
  options,
  async (t) =>
    withCore(async (core) => {
      const f = await fixture(core);
      const response = await f.publish('m5-656-s2-snapshot-ahead');
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal((await response.json()).state, 'ACTIVE');
      // The snapshot's two documents (the second reads the sales channels the first found) ran before the exchange
      // ended; nothing else read availability before it.
      const confirmed = freshAt(f);
      const reads = availabilityReads(f);
      assert.equal(reads.filter((event) => event.at < confirmed).length, 2, JSON.stringify(reads));
      // No extra Shopify read: the same twelve availability documents as a publication without the read-ahead
      // (publication-latency.test.mts), two of them moved before the command.
      assert.equal(reads.length, 12);
      // The step that commits the hold intent waits only for its release check (one round, which the snapshot's two
      // documents outlasted), then acquires: the pre-write read, the DRAFT write and the readback. 4 serial rounds,
      // was 5 (LARGEST_STEP_ROUNDS).
      const [intentStep] = activationSteps(f);
      t.diagnostic(`activation steps ${JSON.stringify(activationSteps(f))}`);
      assert.equal(intentStep?.rounds, 4, JSON.stringify(f.steps));
      assert.equal(f.calls.get('product status write'), 2);
      const [timing] = f.timings;
      const ahead = timing?.spans.find((span) => span.stage === 'availability-read-ahead');
      assert.ok(ahead, JSON.stringify(timing?.spans.map((span) => span.stage)));
      assert.equal(ahead.outcome, 'success');
    }),
);

test(
  '#656 S2: a product changed after its snapshot was read ahead is not held: the acquisition finds it changed',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      // After the exchange, before the command: the merchant removes the product from one sales channel.
      f.beforeCall((label) => {
        if (label === 'shop currency read') f.unpublish(304);
      });
      const response = await f.publish('m5-656-s2-changed-after-read-ahead');
      assert.equal(response.status, 202);
      assert.equal((await response.json()).state, 'OPERATOR_HOLD');
      // The hold intent kept the snapshot read ahead (four channels); the acquisition's own read found three and
      // wrote nothing. An intent that read again would have held and published the changed product.
      assert.equal(f.calls.get('product status write') ?? 0, 0, 'no DRAFT write over the changed product');
      assert.equal(f.calls.get('metafield write') ?? 0, 0);
      assert.equal(availabilityReads(f).length, 3, 'the two documents read ahead, then the acquisition read');
      assert.equal(f.status(), 'ACTIVE', 'the merchant change is left as it is');
      assert.equal(
        (await core.configs.getCurrentPublication(f.shopId, f.configId))?.activationKind,
        'OPERATOR_HOLD',
        'the conflict is held for the operator',
      );
    }),
);

test(
  '#656 S2: a snapshot read ahead for another command, installation, product, config or draft is not used',
  options,
  async () =>
    withCore(async (core) => {
      for (const other of ['command', 'installation', 'product', 'config', 'draft'] as const) {
        const f = await fixture(core);
        const actor = f.actor();
        const key = `m5-656-s2-other-${other}`;
        const ahead = f.configs.readAhead(
          { ...actor, installationGeneration: other === 'installation' ? '2' : actor.installationGeneration },
          other === 'product' ? 'gid://shopify/Product/43' : f.productGid,
          {
            configId: other === 'config' ? randomUUID() : f.configId,
            draftVersion: other === 'draft' ? '2' : '1',
            idempotencyKey: other === 'command' ? `${key}-earlier` : key,
          },
        );
        await ahead.settled;
        // The merchant changes the product after that read: a publish that used it would find the product changed.
        f.unpublish(304);
        const outcome = await f.configs.publish(actor, f.productGid, {
          configId: f.configId,
          draftVersion: '1',
          idempotencyKey: key,
          readAhead: ahead,
        });
        assert.deepEqual(
          outcome.kind === 'accepted' ? outcome.state : outcome,
          'ACTIVE',
          `${other}: the hold read its own snapshot`,
        );
      }
    }),
);

test(
  '#656 S2: no snapshot is read ahead for a replay, or for a config that already has an effective publication',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      const first = await f.publish('m5-656-s2-first');
      assert.equal((await first.json()).state, 'ACTIVE');
      for (const key of ['m5-656-s2-first', 'm5-656-s2-later']) {
        const ahead = f.configs.readAhead(f.actor(), f.productGid, {
          configId: f.configId,
          draftVersion: '1',
          idempotencyKey: key,
        });
        await ahead.settled;
        assert.equal(await ahead.availability, null, key);
      }
    }),
);

test('#656 S2: a refused exchange aborts the availability read ahead, and answers once it settles', options, async () =>
  withCore(async (core) => {
    const f = await fixture(core, { authenticationRounds: 1, fresh: () => 'refuse', availabilityAheadRounds: 6 });
    const response = await f.publish('m5-656-s2-refused-abort');
    assert.equal(response.status, 401);
    assert.ok(
      f.events.some((event) => event.label === 'availability read ahead aborted'),
      JSON.stringify(f.events),
    );
    // Cut short in its first document: the readback of the sales channels never started.
    assert.equal(availabilityReads(f).length, 0, JSON.stringify(f.events));
    assert.ok((f.calls.get('availability read ahead wait') ?? 0) < 5);
    await assertNoEffect(core, f);
    await assertSettled(f);
  }),
);

test(
  '#656 S2: a snapshot still being read ahead when the hold intent is decided is not waited for: the intent reads it',
  options,
  async () =>
    withCore(async (core) => {
      // The read ahead's first document outlasts the whole publish (100 rounds; the publish takes about 40).
      const f = await fixture(core, { availabilityAheadRounds: 100 });
      const response = await f.publish('m5-656-s2-unsettled');
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal((await response.json()).state, 'ACTIVE');
      // The step that commits the hold intent read the snapshot itself and went on; it did not wait for the read.
      const [intentStep] = activationSteps(f);
      assert.ok(intentStep && intentStep.ms < 30 * latencyMs, JSON.stringify(f.steps));
      assert.equal(availabilityReads(f).length, 12, 'the publication read every snapshot itself');
      // The read ahead was still running when the publish ended, which aborted it.
      assert.ok(
        f.events.some((event) => event.label === 'availability read ahead aborted'),
        JSON.stringify(f.events.map((event) => event.label)),
      );
      assert.ok((f.calls.get('availability read ahead wait') ?? 0) < 99);
    }),
);

test(
  '#656 S2: no snapshot is read ahead for a resend of a recorded command on a config never published',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      const key = 'm5-656-s2-recorded-unpublished';
      // The command is recorded, but the publication never takes effect: the product changes after the read ahead,
      // so the acquisition holds it for the operator.
      f.beforeCall((label) => {
        if (label === 'shop currency read') f.unpublish(304);
      });
      const first = await f.publish(key);
      assert.equal((await first.json()).state, 'OPERATOR_HOLD');
      f.beforeCall(() => {});
      assert.equal((await core.configs.getConfig(f.shopId, f.configId))?.effectiveRevisionId, null);
      const read = availabilityReads(f).length;
      // The resend's read ahead: the config is still unpublished and on the same draft, so only the recorded command
      // keeps it from spending a Shopify read.
      const ahead = f.configs.readAhead(f.actor(), f.productGid, {
        configId: f.configId,
        draftVersion: '1',
        idempotencyKey: key,
      });
      await ahead.settled;
      assert.equal(await ahead.availability, null);
      assert.equal(availabilityReads(f).length, read, 'no availability read');
    }),
);

test(
  '#656 S2: stopping the preview reads leaves the availability read running; aborting stops it too',
  options,
  async () =>
    withCore(async (core) => {
      // Three rounds of the first document: a stopped read would end at its next round.
      const f = await fixture(core, { availabilityAheadRounds: 3 });
      const read = (key: string) =>
        f.configs.readAhead(f.actor(), f.productGid, { configId: f.configId, draftVersion: '1', idempotencyKey: key });
      const kept = read('m5-656-s2-stop-previews');
      kept.stopPreviews();
      assert.equal(await kept.previews, null, 'the preview reads stopped');
      const snapshot = await kept.availability;
      assert.equal(snapshot?.productId, f.productGid, 'the availability read went on');
      await kept.settled;
      assert.ok(!f.events.some((event) => event.label === 'availability read ahead aborted'));
      const stopped = read('m5-656-s2-abort');
      // Once its read has started (its first round), abort stops it at the next round.
      while ((f.calls.get('availability read ahead wait') ?? 0) < 3) await new Promise((r) => setTimeout(r, 5));
      stopped.abort();
      assert.equal(await stopped.availability, null);
      await stopped.settled;
      assert.ok(f.events.some((event) => event.label === 'availability read ahead aborted'));
    }),
);

test(
  '#656 S2: publish hands the hold only the read ahead it matched: one of an earlier draft under the same key is not used',
  options,
  async () =>
    withCore(async (core) => {
      const f = await fixture(core);
      const actor = f.actor();
      const key = 'm5-656-s2-earlier-draft';
      // Read ahead for draft 1 under this key: the command is not yet recorded, so it reads the snapshot.
      const ahead = f.configs.readAhead(actor, f.productGid, {
        configId: f.configId,
        draftVersion: '1',
        idempotencyKey: key,
      });
      await ahead.settled;
      assert.ok(await ahead.availability, 'it read the snapshot');
      // The merchant then saves draft 2 and removes the product from one sales channel.
      const config = await core.configs.getConfig(f.shopId, f.configId);
      const saved = await core.transactions.run((tx) =>
        core.configs.updateDraft(tx, {
          shopId: f.shopId,
          configId: f.configId,
          expectedVersion: '1',
          schemaVersion: 'm3-config-draft-v1',
          draftValue: config?.draftValue,
        }),
      );
      assert.equal(saved.kind === 'updated' && saved.config.draftVersion, '2');
      f.unpublish(304);
      // Draft 2 under the same key with draft 1's read ahead: the read matches the command key only. Handed to the
      // hold, its four channels would differ from the acquisition's three and end in OPERATOR_HOLD.
      const outcome = await f.configs.publish(actor, f.productGid, {
        configId: f.configId,
        draftVersion: '2',
        idempotencyKey: key,
        readAhead: ahead,
      });
      assert.deepEqual(outcome.kind === 'accepted' ? outcome.state : outcome, 'ACTIVE');
    }),
);
