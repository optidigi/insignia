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
  writesSoFar,
} from './support/publication-latency.mts';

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
      setDenials,
      steps,
      timings,
    } = await firstPublication(core, { labels: true });
    const started = performance.now();
    const response = await publish('m5-436-first-publication');
    const rounds = roundCount();
    const elapsed = Math.round(performance.now() - started);
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'ACTIVE');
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
        'product-read',
        'eligibility',
        'shop-currency',
        'preview-capture',
        'preview-verify',
        'preparation',
        'command',
        'publication-prepare',
        'publication-advance',
        'activation-advance',
      ],
    );
    const calledKinds = Object.fromEntries((timing.calls ?? []).map((entry) => [entry.kind, entry]));
    assert.deepEqual(Object.keys(calledKinds), ['field-read', 'field-write']);
    assert.equal(calledKinds['field-read']?.count, calls.get('metafield read'));
    assert.equal(calledKinds['field-write']?.count, calls.get('metafield write'));
    for (const entry of timing.calls ?? []) {
      assert.equal(entry.failures, 0, entry.kind);
      assert.ok(entry.maxMs >= latencyMs * 0.9 && entry.totalMs >= entry.count * latencyMs * 0.9, entry.kind);
    }
    assert.match(line, /"calls":\[\{"kind":"field-read"/);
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
    const largest = steps.reduce((max, entry) => (entry.rounds > max.rounds ? entry : max));
    t.diagnostic(`steps ${JSON.stringify(steps.map((entry) => `${entry.kind[0]}${entry.rounds}r/${entry.ms}ms`))}`);
    t.diagnostic(`largest step: ${largest.kind} ${largest.rounds} serial provider rounds, ${largest.ms} ms`);
    assert.ok(largest.rounds <= LARGEST_STEP_ROUNDS, JSON.stringify(largest));
    assert.equal(calls.get('metafield write'), 4);
    assert.equal(calls.get('subscription read'), 1, JSON.stringify(budget));
    assert.equal(calls.get('shop currency read'), 1);
    assert.ok(rounds <= FIRST_PUBLICATION_ROUNDS, `${rounds} rounds ${JSON.stringify(budget)}`);
    assert.equal(calls.get('product read'), 1, 'publish reuses the route product read');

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

const ROUTE_READS_ONLY = { 'product read': 1 };

async function interruptedPublication(core: DurableCore, key: string) {
  const f = await firstPublication(core);
  let writes = 0;
  f.afterWrite(() => {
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
      if (armed && label === 'metafield read') {
        armed = false;
        f.actor().expiresAtMs = Date.now() + 50;
      }
    });
    const response = await f.publish('m5-468-refused');
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend', JSON.stringify(body));
    assert.equal(writesSoFar(f), 0, 'the refused write was never dispatched');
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

const bearer = (tokenExpiresAtMs: number) => `Bearer synthetic-identity.${tokenExpiresAtMs}`;

test('owner decision 25 Nov 2026: a publish whose session token expires mid-way finishes every step in one request', {
  skip: !database,
  timeout: 120000,
}, async (t) => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const legacy = await firstPublication(core);
    legacy.tokens({ legacy: true });
    const refused = await (await legacy.publish('m5-deadline-legacy', bearer(Date.now() + 3_000))).json();
    assert.equal(refused.kind, 'resend', JSON.stringify(refused));
    assert.deepEqual(Object.fromEntries(legacy.calls), ROUTE_READS_ONLY);

    const f = await firstPublication(core);
    f.tokens();
    const started = Date.now();
    const tokenExpiresAtMs = started + 1_000;
    const response = await f.publish('m5-deadline-one-request', bearer(tokenExpiresAtMs));
    const finished = Date.now();
    const body = await response.json();
    t.diagnostic(`token expired ${tokenExpiresAtMs - started} ms in; publish took ${finished - started} ms`);
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.deepEqual([body.kind, body.state], ['accepted', 'ACTIVE']);
    assert.ok(finished > tokenExpiresAtMs, 'the token expired while the publish ran');
    assert.ok(finished - started < PUBLICATION_REQUEST_DEADLINE_MS);
    assert.equal(f.timings.length, 1);
    assert.equal(f.timings[0]?.outcome, 'accepted');
    assert.equal(f.calls.get('metafield write'), 4);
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
    const realNow = Date.now.bind(Date);
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    let writes = 0;
    f.afterWrite(() => {
      if (++writes === 2) offset = PUBLICATION_REQUEST_DEADLINE_MS - PUBLICATION_STEP_MARGIN_MS + 1_000;
    });
    const response = await f.publish('m5-deadline-cap', bearer(realNow() + 10 * 60_000));
    f.afterWrite(() => {});
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.kind, 'resend', JSON.stringify(body));
    assert.equal(body.minimumValidityMs, PUBLICATION_RESEND_VALIDITY_MS);
    assert.match(body.revisionId, /^[a-f0-9-]{36}$/);
    assert.equal(writesSoFar(f), 2, 'it stopped at the step boundary after the write in flight');
    const resumed = await (await f.publish('m5-deadline-cap', bearer(Date.now() + 60_000))).json();
    assert.deepEqual([resumed.kind, resumed.state, resumed.revisionId], ['accepted', 'ACTIVE', body.revisionId]);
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
    const revoked = await firstPublication(core);
    revoked.tokens();
    revoked.afterWrite(() => revoked.revokeGrant());
    const response = await revoked.publish('m5-deadline-revoked', bearer(Date.now() + 3_000));
    const body = await response.json();
    assert.equal(writesSoFar(revoked), 1, 'no write after the grant was revoked');
    assert.equal(response.status, 503, JSON.stringify(body));
    const progress = await core.configs.getCurrentPublication(revoked.shopId, revoked.configId);
    assert.deepEqual([progress?.status, progress?.requestKey], ['requested', 'm5-deadline-revoked']);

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

/**
 * App Bridge as measured on production: `idToken()` returns a 60 s token unchanged until it
 * expires; the next comes about 1 s later.
 */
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
      const f = await firstPublication(core);
      f.tokens({ legacy });
      const bridge = appBridge(Date.now() + 30_000);
      const label = legacy ? 'before' : 'after';
      results[`${label} first`] = await editorPublish(f, bridge, `m5-deadline-${label}-first`);
      results[`${label} republish`] = await editorPublish(f, bridge, `m5-deadline-${label}-again`);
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
