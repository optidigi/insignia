import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import { Pool } from 'pg';
import { prepareSigningForPublication } from '../../src/server/admin/publication-signing.ts';
import {
  PUBLICATION_REQUEST_DEADLINE_MS,
  PUBLICATION_RESEND_VALIDITY_MS,
  PUBLICATION_STEP_MARGIN_MS,
} from '../../src/server/merchant-config.ts';
import { activeSigningKey, automaticSigning, type SigningKeyRow } from './support/automatic-signing.mts';
import {
  database,
  FIRST_PUBLICATION_ROUNDS,
  firstPublication,
  LARGEST_STEP_ROUNDS,
  latencyMs,
  PRODUCTION_ROUND_MS,
  type Preparation,
  releaseModel,
  VIRTUAL_CALL_MS,
  writesSoFar,
} from './support/publication-latency.mts';

test('first publication stops before the policy write if registration disappears during the held observation', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    // From the first hold check after the second field write (the next step's), every provider call in
    // order as it starts and ends, and every call already in flight then as it ends.
    const events: string[] = [];
    let recording = false;
    f.beforeCall((label) => {
      if (f.calls.get('metafield write') === 2 && label === 'product availability read') recording = true;
      if (recording) events.push(`start ${label}`);
    });
    f.afterCall((label) => {
      if (!recording) return;
      events.push(`end ${label}`);
      // The step's hold check is one document since #656 O2. Shopify's registration changes as it ends:
      // a field read overlapping the hold check would still see the registration and write the policy.
      if (label === 'product availability read' && events.filter((e) => e === `end ${label}`).length === 1)
        f.removeRegistration();
    });
    const response = await f.publish('registration-drift-while-checking-hold');
    // The field read follows the hold check: none starts, or is still in flight, before it ends.
    const holdEnd = events.indexOf('end product availability read');
    assert.ok(holdEnd >= 0, `${events}`);
    assert.ok(!events.slice(0, holdEnd).some((e) => e.endsWith('metafield read')), `${events}`);
    assert.ok(events.indexOf('start metafield read') > holdEnd, `${events}`);
    assert.equal(f.calls.get('metafield write'), 2, 'no policy write after registration evidence disappears');
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'OPERATOR_HOLD');
    assert.equal(f.status(), 'DRAFT');
  } finally {
    await core.close();
  }
});

test('#656: a product reactivated right after the acquisition readback the hold check reuses gets no field write', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    let heldReads = 0;
    let changedInStep = -1;
    f.beforeCall((label) => {
      // The DRAFT write's readback is one product read (#656 O2: one document with its sales channels);
      // the next one is the first field step's own hold check. The merchant reactivates the product in between.
      if (f.calls.get('product status write') !== 1 || label !== 'product availability read') return;
      if (++heldReads === 2) {
        f.setStatus('ACTIVE');
        changedInStep = f.steps.length;
      }
    });
    const response = await f.publish('m5-656-reactivated-after-acquisition');
    assert.equal(heldReads >= 2, true);
    // The acquisition step ended without reading the product after its readback: its hold check reused
    // that readback. A fresh read there would have been this second read, inside the acquisition step.
    assert.equal(f.steps[changedInStep - 1]?.kind, 'activation', JSON.stringify(f.steps));
    assert.equal(f.steps[changedInStep]?.kind, 'publication', JSON.stringify(f.steps));
    assert.equal(f.calls.get('metafield write') ?? 0, 0, 'no field write without a fresh held observation');
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'OPERATOR_HOLD');
    assert.equal(f.calls.get('product status write'), 1, 'the merchant change is left as it is');
  } finally {
    await core.close();
  }
});

test('#656: a sales channel removed after the observation the restore reuses is re-held, not published', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    const labels: string[] = [];
    let readsBeforeRestore = -1;
    f.beforeCall((label) => {
      // Between the restore's reused held observation and its ACTIVE write (the second status write;
      // a call is counted after this hook).
      if (label === 'product status write' && f.calls.get('product status write') === 1) {
        f.unpublish(304);
        // The product reads right before this write: one held observation (one document since #656 O2),
        // as the restore reuses it. A restore reading again before its write would make it two.
        let index = labels.length;
        while (index > 0 && ['product availability read', 'sales channel read'].includes(labels[index - 1] ?? ''))
          index--;
        readsBeforeRestore = labels.slice(index).filter((entry) => entry === 'product availability read').length;
      }
      labels.push(label);
    });
    const response = await f.publish('m5-656-unpublished-before-restore');
    assert.equal(readsBeforeRestore, 1, JSON.stringify(labels));
    assert.equal(response.status, 202);
    // The activated publication's restore is held for the operator (spec §3.1).
    assert.equal((await response.json()).state, 'RESTORATION_CONFLICT');
    // DRAFT hold, ACTIVE restore, then the one compensating DRAFT re-hold after the exact readback.
    assert.equal(f.calls.get('product status write'), 3);
    assert.equal(f.status(), 'DRAFT');
  } finally {
    await core.close();
  }
});

test('#656 O4: a field changed after the activation decision stops the restore, which checks the fields itself', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    // After the last field write: its readback (3 reads), the ready step's (3) and the decision's (3). The next
    // field read is the first after the activation decision committed: the restore's own projection read (before
    // O4, the publication's separate active check). Shopify loses the registration as it starts.
    let readsAfterWrites = 0;
    f.beforeCall((label) => {
      if (label !== 'metafield read' || f.calls.get('metafield write') !== 4) return;
      if (++readsAfterWrites === 10) f.removeRegistration();
    });
    const response = await f.publish('m5-656-o4-drift-before-restore');
    assert.equal(response.status, 202);
    const body = await response.json();
    assert.equal(body.state, 'RESTORATION_CONFLICT', JSON.stringify(body));
    assert.equal(f.calls.get('product status write'), 1, 'no restore write over drifted fields');
    assert.equal(f.status(), 'DRAFT', 'the product stays held');
    // The publication's active check did not run before the restore: only the restore read the fields.
    assert.equal(readsAfterWrites, 12);
  } finally {
    await core.close();
  }
});

test('#656 O4: a product changed after the hold intent commits is not held: the acquisition reads it before its write', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    // The snapshot is the first two availability documents (the first learns the sales channels). The next
    // provider call starts after the advance committed the hold intent and ACQUISITION_PENDING: the acquisition's
    // pre-write read. The merchant removes the product from one sales channel as it starts. An acquisition that
    // decided on the stored pre-hold snapshot instead would send its DRAFT write first.
    let durableAtChange: Promise<string | null | undefined> | null = null;
    f.beforeCall((label) => {
      if (durableAtChange) return;
      const acquisitionRead = label === 'product availability read' && f.calls.get('product availability read') === 2;
      if (!acquisitionRead && label !== 'product status write') return;
      durableAtChange = core.configs
        .getCurrentPublication(f.shopId, f.configId)
        .then((current) => current?.activationKind);
      f.unpublish(304);
    });
    const response = await f.publish('m5-656-o4-changed-after-hold-intent');
    assert.equal(f.calls.get('product status write') ?? 0, 0, 'no DRAFT write over the changed product');
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'OPERATOR_HOLD');
    assert.equal(f.calls.get('metafield write') ?? 0, 0);
    assert.equal(f.status(), 'ACTIVE', 'the merchant change is left as it is');
    assert.equal(await durableAtChange, 'ACQUISITION_PENDING', 'the intent was durable when the product changed');
    assert.equal(
      (await core.configs.getCurrentPublication(f.shopId, f.configId))?.activationKind,
      'OPERATOR_HOLD',
      'the conflict is held for the operator',
    );
  } finally {
    await core.close();
  }
});

test('#436: a first publication spends its provider calls on sequencing, not repeated gates', {
  skip: !database,
  timeout: 120000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const {
      publish,
      calls,
      rounds: roundCount,
      status: currentStatus,
      setDenials,
      steps,
      timings,
    } = await firstPublication(core, { labels: true });
    const started = performance.now();
    const response = await publish('m5-436-first-publication');
    const rounds = roundCount();
    const status = currentStatus();
    const elapsed = Math.round(performance.now() - started);
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'ACTIVE');
    assert.equal(status, 'ACTIVE', 'the owned hold was acquired and restored');
    // One timing line per publish request, through the production log whitelist.
    assert.equal(timings.length, 1);
    const [timing] = timings;
    assert.ok(timing);
    let line = '';
    createObservability({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          line += chunk;
          callback();
        },
      }),
    }).logger.info('publication_request_timing', { publicationTiming: timing });
    assert.match(line, /"event":"publication_request_timing"/);
    assert.equal(timing.outcome, 'accepted');
    assert.equal(timing.state, 'ACTIVE');
    assert.equal(timing.truncated, false);
    assert.ok(timing.totalMs >= rounds * latencyMs && timing.totalMs <= elapsed, `${timing.totalMs}`);
    const byStage = new Map<string, { count: number; ms: number }>();
    for (const span of timing.spans) {
      const entry = byStage.get(span.stage) ?? { count: 0, ms: 0 };
      byStage.set(span.stage, { count: entry.count + 1, ms: entry.ms + span.durationMs });
      assert.equal(span.outcome, 'success');
    }
    t.diagnostic(`timing ${timing.totalMs} ms ${JSON.stringify(Object.fromEntries(byStage))}`);
    t.diagnostic(`calls ${JSON.stringify(timing.calls)}`);
    assert.deepEqual(
      [...byStage.keys()],
      [
        'authentication',
        // This model reads nothing ahead, so `eligibility` makes the Partner read itself. With the read-ahead
        // (#656 O3), `partner-read` is its own span: publication-latency-precommand.test.mts.
        'product-read',
        'eligibility',
        'shop-currency',
        'preview-capture',
        'preview-verify',
        'command',
        'publication-prepare',
        'publication-advance',
        'activation-advance',
        // #656 O4: each product status write, inside its activation advance.
        'status-write',
      ],
    );
    // #656 O4: the hold's DRAFT write in the step that also commits its intent, and the restore's ACTIVE write.
    const parentOf = (span: (typeof timing.spans)[number]) => timing.spans.find((entry) => entry.id === span.parentId);
    const writes = timing.spans.filter((span) => span.stage === 'status-write');
    assert.deepEqual(
      writes.map((span) => parentOf(span)?.stage),
      ['activation-advance', 'activation-advance'],
    );
    assert.ok(
      writes.every((span) => span.durationMs >= latencyMs * 0.9),
      JSON.stringify(writes),
    );
    // Every Shopify call of the advances, by kind, within the log whitelist: as many as the provider doubles saw.
    const calledKinds = Object.fromEntries((timing.calls ?? []).map((entry) => [entry.kind, entry]));
    assert.deepEqual(Object.keys(calledKinds), [
      'availability-read',
      'availability-readback',
      'status-write',
      'field-read',
      'field-write',
    ]);
    assert.equal(calledKinds['status-write']?.count, calls.get('product status write'));
    // The acquisition's and the restore's readbacks; every other availability document is a read.
    assert.equal(calledKinds['availability-readback']?.count, 2);
    assert.equal(
      (calledKinds['availability-read']?.count ?? 0) + (calledKinds['availability-readback']?.count ?? 0),
      calls.get('product availability read'),
    );
    assert.equal(calledKinds['field-read']?.count, calls.get('metafield read'));
    assert.equal(calledKinds['field-write']?.count, calls.get('metafield write'));
    for (const entry of timing.calls ?? []) {
      assert.equal(entry.failures, 0, entry.kind);
      assert.ok(entry.maxMs >= latencyMs * 0.9 && entry.totalMs >= entry.count * latencyMs * 0.9, entry.kind);
    }
    assert.match(line, /"calls":\[\{"kind":"availability-read"/);
    assert.equal(
      byStage.get('publication-advance')?.count,
      steps.filter((entry) => entry.kind === 'publication').length,
    );
    assert.equal(byStage.get('activation-advance')?.count, steps.filter((entry) => entry.kind === 'activation').length);
    const budget = Object.fromEntries([...calls].sort());
    const total = [...calls.values()].reduce((sum, value) => sum + value, 0);
    t.diagnostic(
      `latency ${latencyMs} ms/call: ${elapsed} ms, ${rounds} serial provider rounds, ${total} calls ${JSON.stringify(budget)}`,
    );
    t.diagnostic(
      `at production's ~${PRODUCTION_ROUND_MS} ms a round: ${rounds * PRODUCTION_ROUND_MS} ms of provider wait`,
    );
    // #468: the step margin must cover the largest single step (one publication or activation advance).
    const largest = steps.reduce((max, entry) => (entry.rounds > max.rounds ? entry : max));
    t.diagnostic(`steps ${JSON.stringify(steps.map((entry) => `${entry.kind[0]}${entry.rounds}r/${entry.ms}ms`))}`);
    t.diagnostic(`largest step: ${largest.kind} ${largest.rounds} serial provider rounds, ${largest.ms} ms`);
    assert.ok(largest.rounds <= LARGEST_STEP_ROUNDS, JSON.stringify(largest));
    // Sequencing work stays: hold and restore status writes, four field writes, each read back.
    assert.equal(calls.get('product status write'), 2);
    assert.equal(calls.get('metafield write'), 4);
    // Repeated gates within one request do not: an allowed subscription check and the shop
    // currency are reused, not read again before every publication step. #656 O4: the post-command decision,
    // for the immutable revision (no editor labels), decides on the pre-command decision's Partner read.
    assert.equal(calls.get('subscription read'), 1, JSON.stringify(budget));
    assert.equal(calls.get('shop currency read'), 1);
    // A held-product observation reads its four sales channels together, and is not repeated
    // between two field writes. Before #436 this publication took 146 rounds.
    // The shop currency and subscription reads before the command are independent: one round.
    // #656 O1 (69 rounds before): publish reuses the route's product read; the hold check after
    // acquisition reuses its held readback, and the restore's pre-write check the observation just
    // before it; an activation decision observes the hold once; independent release, projection,
    // snapshot and hold reads run together. #656 O2 (54 rounds before): each availability check reads
    // the product and its known sales channels in one aliased document.
    assert.ok(rounds <= FIRST_PUBLICATION_ROUNDS, `${rounds} rounds ${JSON.stringify(budget)}`);
    assert.equal(calls.get('product read'), 1, 'publish reuses the route product read');
    // Eleven availability observations. Before O1 there were fourteen: the hold check right after
    // acquisition, the activation's first hold check and the restore's pre-write read repeated a read
    // with no write since. Each bracketed its channel reads with two product reads (22 reads after O1);
    // since O2 an observation whose sales channels are known reads them with the product in one
    // document. Only the first snapshot, which learns them from the product, needs a second (12).
    assert.equal(calls.get('product availability read'), 12, JSON.stringify(budget));
    assert.equal(calls.get('sales channel read') ?? 0, 0, JSON.stringify(budget));

    // A denial is never reused: the next request reads the subscription again and proceeds.
    const read = () => calls.get('subscription read') ?? 0;
    setDenials(1);
    let before = read();
    assert.equal((await publish('m5-436-denied')).status, 422);
    assert.equal(read() - before, 1);
    before = read();
    const republished = await publish('m5-436-after-denial');
    assert.equal(republished.status, 202, await republished.clone().text());
    assert.ok(read() - before >= 1, 'the request after a denial reads the subscription again');
  } finally {
    await core.close();
  }
});

/** A request stopped before any step: only the route's own product check ran; no publication read, capture or write. */
const ROUTE_READS_ONLY = { 'product read': 1 };

/** #468: the staff session ends while a step runs; the server answers `resend` at the next stop point. */
async function interruptedPublication(core: DurableCore, key: string) {
  const f = await firstPublication(core);
  let writes = 0;
  f.afterWrite(() => {
    // The request's session token runs out right after the second acknowledged provider write.
    if (++writes === 2) f.actor().expiresAtMs = Date.now() + 50;
  });
  const response = await f.publish(key);
  f.afterWrite(() => {});
  assert.equal(response.status, 202, await response.clone().text());
  const body = await response.json();
  assert.equal(body.kind, 'resend', JSON.stringify(body));
  assert.equal(body.minimumValidityMs, PUBLICATION_RESEND_VALIDITY_MS);
  assert.match(body.revisionId, /^[a-f0-9-]{36}$/);
  assert.equal(f.timings.at(-1)?.outcome, 'resend');
  // Its progress is persisted: the publication operation stays open, not failed or held.
  const progress = await core.configs.getCurrentPublication(f.shopId, f.configId);
  assert.equal(progress?.operationId, body.revisionId);
  assert.notEqual(progress?.phase, 'active');
  assert.notEqual(progress?.status, 'failed');
  assert.equal(writesSoFar(f), 2, 'it stopped at the step boundary after the write in flight');
  return { ...f, revisionId: body.revisionId as string };
}
async function resumesOnce(
  core: DurableCore,
  f: Awaited<ReturnType<typeof firstPublication>>,
  key: string,
  revisionId: string,
) {
  const resumed = await f.publish(key);
  assert.equal(resumed.status, 202, await resumed.clone().text());
  const body = await resumed.json();
  assert.equal(body.kind, 'accepted', JSON.stringify(body));
  assert.equal(body.state, 'ACTIVE');
  assert.equal(body.revisionId, revisionId);
  assert.equal(f.status(), 'ACTIVE', 'the owned hold was acquired once and restored');
  // The writes of one uninterrupted publication, each exactly once: none repeated or replayed.
  assert.equal(f.calls.get('product status write'), 2);
  assert.equal(f.calls.get('metafield write'), 4);
  const config = await core.configs.getConfig(f.shopId, f.configId);
  assert.equal(config?.effectiveOperationId, revisionId);
}

test('#468: a session that ends between publication steps is resent with the next session, exactly once', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await interruptedPublication(core, 'm5-468-continue');
    // Same staff member, new session token: the same idempotent request resumes from the persisted step.
    f.session({ sessionId: 'synthetic-session-2', expiresAtMs: Date.now() + 60000 });
    await resumesOnce(core, f, 'm5-468-continue', f.revisionId);
  } finally {
    await core.close();
  }
});

test('#468: another staff member with edit permission can resend and finish the publication', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await interruptedPublication(core, 'm5-468-other-staff');
    // Custody is keyed by shop and product, so another staff member in the same browser profile
    // resends it; the route's fresh online exchange proves their own authority.
    f.session({ staffId: 'synthetic-other-staff', sessionId: 'synthetic-session-3', expiresAtMs: Date.now() + 60000 });
    await resumesOnce(core, f, 'm5-468-other-staff', f.revisionId);
  } finally {
    await core.close();
  }
});

test('#468: a publication cannot be resent after a reinstall', { skip: !database, timeout: 120000 }, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await interruptedPublication(core, 'm5-468-reinstall');
    const generation = await core.transactions.run((tx) => core.tenants.startInstallation(tx, f.shopId));
    f.session({
      installationGeneration: generation,
      sessionId: 'synthetic-session-5',
      expiresAtMs: Date.now() + 60000,
    });
    const refused = await f.publish('m5-468-reinstall');
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.equal((await refused.clone().json()).code, 'INSTALLATION_CHANGED');
    assert.equal(writesSoFar(f), 2, 'nothing was written under the new installation');
  } finally {
    await core.close();
  }
});

test('#468: a session too short for the next step stops before any work', { skip: !database }, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    f.session({ expiresAtMs: Date.now() + PUBLICATION_STEP_MARGIN_MS - 1000 });
    const response = await f.publish('m5-468-short');
    const body = await response.json();
    assert.equal(response.status, 202);
    assert.equal(body.kind, 'resend');
    assert.equal(body.revisionId, undefined, 'nothing was admitted yet');
    assert.deepEqual(Object.fromEntries(f.calls), ROUTE_READS_ONLY);
  } finally {
    await core.close();
  }
});

test('#468: a session that ends inside a step: the provider write is refused before dispatch, then resent cleanly', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    let armed = true;
    f.beforeCall((label) => {
      // The step started with enough session; it runs out during the read that precedes the hold mutation.
      if (armed && label === 'product availability read') {
        armed = false;
        f.actor().expiresAtMs = Date.now() + 50;
      }
    });
    const response = await f.publish('m5-468-refused');
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend', JSON.stringify(body));
    assert.equal(writesSoFar(f), 0, 'the refused hold mutation was never dispatched');
    const held = await core.configs.getCurrentPublication(f.shopId, f.configId);
    assert.notEqual(held?.activationKind, 'OPERATOR_HOLD');
    f.session({ sessionId: 'synthetic-session-6', expiresAtMs: Date.now() + 60000 });
    await resumesOnce(core, f, 'm5-468-refused', body.revisionId);
  } finally {
    await core.close();
  }
});

test('#468: preparation cut short by the ending session is resent, not denied; a genuine refusal stays a 422 rejection', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    let cutShort = true;
    const f = await firstPublication(core, {
      async preparePublication(actor) {
        if (!cutShort) return { ready: true, reason: null };
        // Release collection is bounded by the session deadline: it reaches it and reports not ready.
        cutShort = false;
        actor.expiresAtMs = Date.now() + 20;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { ready: false, reason: 'Publication verification is unavailable. Contact support.' };
      },
    });
    const first = await f.publish('m5-468-preparation');
    const body = await first.json();
    assert.equal(first.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend');
    assert.equal(body.revisionId, undefined, 'the durable command was not committed');
    f.session({ sessionId: 'synthetic-session-7', expiresAtMs: Date.now() + 60000 });
    const resumed = await f.publish('m5-468-preparation');
    assert.equal((await resumed.json()).state, 'ACTIVE');

    const denied = await firstPublication(core, {
      preparePublication: async () => ({ ready: false, reason: 'Publication verification is unavailable.' }),
    });
    const refused = await denied.publish('m5-468-denied');
    assert.equal(refused.status, 422, 'with session time left a refusal is reported, not resent');
    assert.equal((await refused.clone().json()).code, 'PUBLICATION_UNAVAILABLE');
  } finally {
    await core.close();
  }
});

test('#466 B with #468: an abandoned request is answered, never resent or resumed; Publish works again', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    let writes = 0;
    // The session ends right after the hold (the first product status write); then the tab closes.
    f.afterWrite(() => {
      if (++writes === 1) f.actor().expiresAtMs = Date.now() + 50;
    });
    const first = await (await f.publish('m5-466-abandon')).json();
    f.afterWrite(() => {});
    assert.equal(first.kind, 'resend', JSON.stringify(first));
    assert.equal(f.status(), 'DRAFT');
    assert.equal((await core.configs.getCurrentPublication(f.shopId, f.configId))?.phase, 'prepared');
    // After the quiet period the worker restores the product exactly and finalizes the request.
    assert.deepEqual(
      { ...(await f.worker().runPass({ shopIds: [f.shopId] })), flaggedHolds: 0 },
      { restored: 1, finalized: 1, flagged: 0, flaggedHolds: 0 },
    );
    assert.equal(f.status(), 'ACTIVE');
    const writesAfterRestore = writesSoFar(f);
    assert.equal(writesAfterRestore, 2, 'hold and restore only; no metafield write');
    // The journal resends the original request with a new session: answered, not resumed.
    f.session({ sessionId: 'synthetic-session-466', expiresAtMs: Date.now() + 60000 });
    const resent = await (await f.publish('m5-466-abandon')).json();
    assert.deepEqual(
      [resent.kind, resent.state, resent.revisionId],
      ['accepted', 'ABANDONED_RESTORED', first.revisionId],
    );
    // A session too short for a step does not turn the abandoned request into `resend` either.
    f.session({ expiresAtMs: Date.now() + PUBLICATION_STEP_MARGIN_MS - 1000 });
    const short = await (await f.publish('m5-466-abandon')).json();
    assert.deepEqual([short.kind, short.state], ['accepted', 'ABANDONED_RESTORED']);
    assert.equal(writesSoFar(f), writesAfterRestore);
    // The editor names the abandoned request (so its journal settles) and allows Publish.
    f.session({ expiresAtMs: Date.now() + 60000 });
    const view = await f.configs.read(f.actor(), f.productGid);
    assert.equal(view.config?.publication.state, 'ABANDONED_RESTORED');
    assert.equal(view.config?.publication.revisionId, first.revisionId);
    assert.equal(view.config?.publication.requestKey, 'm5-466-abandon');
    assert.equal(view.config?.publication.reason, null);
    assert.equal(view.config?.publishEligibility.allowed, true);
    // Publish again: a new request runs to ACTIVE.
    const again = await (await f.publish('m5-466-again')).json();
    assert.deepEqual([again.kind, again.state], ['accepted', 'ACTIVE']);
  } finally {
    await core.close();
  }
});

const bearer = (tokenExpiresAtMs: number) => `Bearer synthetic-identity.${tokenExpiresAtMs}`;

test('owner decision 25 Nov 2026: a publish whose session token expires mid-way finishes every step in one request', {
  skip: !database,
  timeout: 120000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    // Before the decision a token with 3 s left could not start a step: the request answered `resend`.
    const legacy = await firstPublication(core);
    legacy.tokens({ legacy: true });
    const refused = await (await legacy.publish('m5-deadline-legacy', bearer(Date.now() + 3_000))).json();
    assert.equal(refused.kind, 'resend', JSON.stringify(refused));
    assert.deepEqual(Object.fromEntries(legacy.calls), ROUTE_READS_ONLY);

    const f = await firstPublication(core);
    f.tokens();
    const started = Date.now();
    const tokenExpiresAtMs = started + 3_000;
    const response = await f.publish('m5-deadline-one-request', bearer(tokenExpiresAtMs));
    const finished = Date.now();
    const body = await response.json();
    t.diagnostic(`token expired ${tokenExpiresAtMs - started} ms in; publish took ${finished - started} ms`);
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.deepEqual([body.kind, body.state], ['accepted', 'ACTIVE']);
    assert.ok(finished > tokenExpiresAtMs, 'the token expired while the publish ran');
    assert.ok(finished - started < PUBLICATION_REQUEST_DEADLINE_MS);
    // One request, no resend: every write once, the owned hold acquired and restored.
    assert.equal(f.timings.length, 1);
    assert.equal(f.timings[0]?.outcome, 'accepted');
    assert.equal(f.calls.get('product status write'), 2);
    assert.equal(f.calls.get('metafield write'), 4);
    assert.equal(f.status(), 'ACTIVE');
  } finally {
    await core.close();
  }
});

test('owner decision 25 Nov 2026: no step starts within the step margin of 60 s after acceptance; the request is resent between steps', {
  skip: !database,
  timeout: 120000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    f.tokens();
    // The server's clock jumps 46 s ahead right after the second acknowledged write: 14 s remain of
    // the request's 60 s, less than the step margin, so the next step must not start.
    const realNow = Date.now.bind(Date);
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    let writes = 0;
    f.afterWrite(() => {
      if (++writes === 2) offset = PUBLICATION_REQUEST_DEADLINE_MS - PUBLICATION_STEP_MARGIN_MS + 1_000;
    });
    // The token itself has plenty of life left (it is not what stops the publish).
    const response = await f.publish('m5-deadline-cap', bearer(realNow() + 10 * 60_000));
    f.afterWrite(() => {});
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend', JSON.stringify(body));
    assert.equal(body.minimumValidityMs, PUBLICATION_RESEND_VALIDITY_MS);
    assert.match(body.revisionId, /^[a-f0-9-]{36}$/);
    assert.equal(writesSoFar(f), 2, 'it stopped at the step boundary after the write in flight');
    // The resend authenticates with a new valid token and finishes from the persisted step, each write once.
    const resumed = await (await f.publish('m5-deadline-cap', bearer(Date.now() + 60_000))).json();
    assert.deepEqual([resumed.kind, resumed.state, resumed.revisionId], ['accepted', 'ACTIVE', body.revisionId]);
    assert.equal(f.calls.get('product status write'), 2);
    assert.equal(f.calls.get('metafield write'), 4);
  } finally {
    await core.close();
  }
});

test('owner decision 25 Nov 2026: a publish whose session token is expired on arrival is rejected as before', {
  skip: !database,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const f = await firstPublication(core);
    f.tokens();
    const response = await f.publish('m5-deadline-expired', bearer(Date.now() - 1));
    assert.equal(response.status, 401);
    assert.equal(f.calls.size, 0, 'no provider call');
  } finally {
    await core.close();
  }
});

test('owner decision 25 Nov 2026: an online staff grant that becomes invalid mid-publish stops its writes', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    // Revoked in Shopify after the first acknowledged write: the remaining writes fail closed.
    const revoked = await firstPublication(core);
    revoked.tokens();
    revoked.afterWrite(() => revoked.revokeGrant());
    const response = await revoked.publish('m5-deadline-revoked', bearer(Date.now() + 3_000));
    const body = await response.json();
    assert.equal(writesSoFar(revoked), 1, 'no write after the grant was revoked');
    // As today for a refused write: the coordinator classifies Shopify's refusal and leaves the held
    // product to operator reconciliation; it is never published on a revoked grant.
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.deepEqual([body.kind, body.state], ['accepted', 'OPERATOR_HOLD']);
    assert.equal(revoked.status(), 'DRAFT', 'the product stays held');

    // A grant that expires soon bounds the publish too: no step starts near its end; the request is resent.
    const expiring = await firstPublication(core);
    expiring.tokens({ grantMs: 30_000 + PUBLICATION_STEP_MARGIN_MS - 1_000 });
    const stopped = await (await expiring.publish('m5-deadline-grant', bearer(Date.now() + 60_000))).json();
    assert.equal(stopped.kind, 'resend', JSON.stringify(stopped));
    assert.deepEqual(Object.fromEntries(expiring.calls), ROUTE_READS_ONLY);
  } finally {
    await core.close();
  }
});

test('owner decision 25 Nov 2026: a store that still needs its signing key is resent, not failed, once the token is too short', {
  skip: !database,
  timeout: 120000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const signingFor = (rows: SigningKeyRow[]) => {
      const fake = automaticSigning(rows);
      const preparePublication: Preparation = (actor) =>
        prepareSigningForPublication(actor, {
          kind: 'automatic',
          automatic: fake.signing,
          token: 'synthetic-identity',
          timezone: 'Europe/Amsterdam',
        });
      return { ...fake, preparePublication };
    };
    // The token has 10 s left: enough to authenticate, too short to provision a key with.
    const needsKey = signingFor([]);
    const f = await firstPublication(core, { preparePublication: needsKey.preparePublication });
    f.tokens();
    const response = await f.publish('m5-deadline-signing', bearer(Date.now() + 10_000));
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend', JSON.stringify(body));
    assert.equal(body.minimumValidityMs, PUBLICATION_RESEND_VALIDITY_MS);
    assert.equal(body.revisionId, undefined, 'the durable command was not committed');
    assert.equal(await core.configs.getCurrentPublication(f.shopId, f.configId), null);
    assert.equal(writesSoFar(f), 0, 'no provider write');
    assert.deepEqual(needsKey.identityCalls, [], 'the short token was never used to provision');
    assert.equal(f.timings.at(-1)?.outcome, 'resend');

    // A store that already has its key publishes on the same short token, in one request.
    const hasKey = signingFor([activeSigningKey]);
    const g = await firstPublication(core, { preparePublication: hasKey.preparePublication });
    g.tokens();
    const published = await (await g.publish('m5-deadline-signing-ready', bearer(Date.now() + 10_000))).json();
    assert.deepEqual([published.kind, published.state], ['accepted', 'ACTIVE']);
    assert.equal(g.timings.length, 1);
    assert.deepEqual(hasKey.identityCalls, []);
  } finally {
    await core.close();
  }
});

/** App Bridge as measured on production (PR #665): `idToken()` returns a 60 s token unchanged until it
 * expires; the next is issued about 1 s later. `firstExpiresAtMs` is the expiry of the token at the click. */
function appBridge(firstExpiresAtMs: number) {
  const tokenAt = (at: number) => {
    let expiresAtMs = firstExpiresAtMs;
    while (at >= expiresAtMs) {
      if (at < expiresAtMs + 1_000) return null;
      expiresAtMs += 61_000;
    }
    return expiresAtMs;
  };
  return {
    /** readFreshBridgeToken: poll until a token with at least `validityMs` left is available. */
    async token(validityMs: number) {
      for (;;) {
        const at = Date.now();
        const expiresAtMs = tokenAt(at);
        if (expiresAtMs !== null && expiresAtMs - at >= validityMs) return expiresAtMs;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    },
  };
}
/** The editor's sendUntilAccepted: send with the ordinary 2 s token floor, then resend (at most three
 * times) with the validity a `resend` names. Times are wall clock, including the token waits. */
async function editorPublish(
  f: Awaited<ReturnType<typeof firstPublication>>,
  bridge: ReturnType<typeof appBridge>,
  key: string,
) {
  const started = Date.now();
  let tokenWaitMs = 0;
  let requests = 0;
  const send = async (validityMs: number) => {
    const waiting = Date.now();
    const expiresAtMs = await bridge.token(validityMs);
    tokenWaitMs += Date.now() - waiting;
    requests++;
    return (await f.publish(key, bearer(expiresAtMs))).json();
  };
  let body = await send(2_000);
  for (let resent = 0; body.kind === 'resend' && resent < 3; resent++) body = await send(body.minimumValidityMs);
  return { ms: Date.now() - started, tokenWaitMs, requests, kind: body.kind, state: body.state };
}

test('owner decision 25 Nov 2026: with App Bridge tokens, a first publish and a republish each take one request', {
  skip: !database,
  timeout: 600000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const results: Record<string, Awaited<ReturnType<typeof editorPublish>>> = {};
    for (const legacy of [true, false]) {
      // At production call latency the release model runs in real time, with its ~5 s collections; at a
      // faster latency its virtual clock would not match the session tokens' wall clock, so it is left out.
      const release = latencyMs === VIRTUAL_CALL_MS ? releaseModel({ background: true, recordAgeMs: null }) : undefined;
      try {
        const f = await firstPublication(core, release ? { release } : {});
        f.tokens({ legacy });
        // The click comes with 30 s left on the current token; the republish follows at once.
        const bridge = appBridge(Date.now() + 30_000);
        const label = legacy ? 'before' : 'after';
        results[`${label} first`] = await editorPublish(f, bridge, `m5-deadline-${label}-first`);
        results[`${label} republish`] = await editorPublish(f, bridge, `m5-deadline-${label}-again`);
      } finally {
        release?.close();
      }
    }
    for (const [label, result] of Object.entries(results)) t.diagnostic(`${label} ${JSON.stringify(result)}`);
    for (const label of ['after first', 'after republish']) {
      const result = results[label];
      assert.deepEqual([result?.kind, result?.state, result?.requests], ['accepted', 'ACTIVE', 1], label);
    }
  } finally {
    await core.close();
  }
});

/** One publish request with the release model; times are virtual (production call latency). */
