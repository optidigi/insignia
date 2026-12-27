import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { Client } from 'pg';
import { fixture } from './support/buyer-fixture.mts';

/**
 * These operations take shop and installation locks. The signing fence holds them
 * exclusively, so the requests answer 409 BUSY after lock_timeout 2 s (spec §8.4).
 */
const connectionString = process.env.DATABASE_URL;

async function counts(f: Awaited<ReturnType<typeof fixture>>) {
  const { rows } = await f.pool.query<{ commands: number; quotes: number; sets: number; renewals: number }>(
    `SELECT
       (SELECT count(*)::int FROM buyer_commands WHERE shop_id=$1) commands,
       (SELECT count(*)::int FROM accepted_quotes WHERE shop_id=$1) quotes,
       (SELECT count(*)::int FROM quote_authorization_sets WHERE shop_id=$1) sets,
       (SELECT count(*)::int FROM quote_authorization_renewals WHERE shop_id=$1) renewals`,
    [f.shopId],
  );
  return rows[0];
}

async function failure(response: Response) {
  const body = await response.json();
  return {
    status: response.status,
    code: body.code,
    retryable: body.retryable,
    retryAfter: response.headers.get('Retry-After'),
    acceptanceOutcome: body.acceptanceOutcome,
  };
}

async function fence(
  t: TestContext,
  f: Awaited<ReturnType<typeof fixture>>,
  step?: 'linkQuote' | 'finishApplication' | 'findCompleted' | 'resolveBuyerAcceptance',
) {
  // Its own connection: the fixture's pool would wait for a borrowed client while closing.
  const holder = new Client({ connectionString });
  await holder.connect();
  t.after(async () => {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
  });
  const hold = async () => {
    await holder.query('BEGIN');
    await holder.query('SELECT * FROM signing_key_scope($1, 1::bigint, true)', [f.shopId]);
  };
  if (step) {
    // Let earlier transactions finish, then take the real fence just before this operation.
    const repository = step === 'linkQuote' || step === 'finishApplication' ? f.core.buyers : f.core.acceptedQuotes;
    const store = repository as unknown as Record<typeof step, (...args: unknown[]) => Promise<unknown>>;
    const original = store[step];
    store[step] = async (...args) => {
      store[step] = original;
      await hold();
      return original(...args);
    };
  }
  return async (route: string, body: unknown, method = 'POST') => {
    if (!step) await hold();
    const started = Date.now();
    const pending = f.http(route, body, method).then(failure);
    let timer: NodeJS.Timeout | undefined;
    let elapsed: number;
    let outcome: Awaited<ReturnType<typeof failure>> | 'still waiting';
    try {
      outcome = await Promise.race([
        pending,
        new Promise<'still waiting'>((resolve) => {
          timer = setTimeout(() => resolve('still waiting'), 5000);
        }),
      ]);
      elapsed = Date.now() - started;
    } finally {
      clearTimeout(timer);
      await holder.query('ROLLBACK');
      await pending;
    }
    if (outcome !== 'still waiting') assert.ok(elapsed >= 1900, `waited the lock_timeout (${elapsed} ms)`);
    return outcome;
  };
}

const busy = { status: 409, code: 'BUSY', retryable: true, retryAfter: '1', acceptanceOutcome: undefined };

test('an acceptance or renewal that arrives while the shop fence is held is bounded by lock_timeout too', {
  skip: !connectionString,
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const whileHeld = await fence(t, f);

  const proposal = await (await f.http('quote-proposals', f.body)).json();
  const accept = { capability: f.session.capability, hash: proposal.hash, idempotencyKey: randomUUID() };
  const route = `quote-proposals/${proposal.proposalId}/accept`;
  assert.deepEqual(await whileHeld(route, accept), busy);
  assert.equal(f.signings(), 0);
  assert.deepEqual(await counts(f), { commands: 0, quotes: 0, sets: 0, renewals: 0 });
  const accepted = await f.http(route, accept);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const original = await accepted.json();
  const replay = await f.http(route, accept);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).setId, original.setId);
  assert.equal(f.signings(), 1);
  assert.deepEqual(await counts(f), { commands: 1, quotes: 1, sets: 1, renewals: 0 });

  f.advance(86400000);
  const renew = { ...f.body, idempotencyKey: randomUUID() };
  const renewRoute = `quotes/${original.quoteId}/renew`;
  assert.deepEqual(await whileHeld(renewRoute, renew), busy);
  assert.equal(f.signings(), 1);
  assert.deepEqual(await counts(f), { commands: 1, quotes: 1, sets: 1, renewals: 0 });
  const renewed = await f.http(renewRoute, renew);
  assert.equal(renewed.status, 200, await renewed.clone().text());
  const renewal = await renewed.json();
  const renewalReplay = await f.http(renewRoute, renew);
  assert.equal((await renewalReplay.json()).setId, renewal.setId);
  assert.equal(f.signings(), 2);
  assert.deepEqual(await counts(f), { commands: 2, quotes: 1, sets: 2, renewals: 1 });
});

for (const step of ['linkQuote', 'finishApplication'] as const)
  test(`an acceptance whose ${step} meets a held shop fence is 409 BUSY and replays the signed set`, {
    skip: !connectionString,
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t);
    const proposal = await (await f.http('quote-proposals', f.body)).json();
    const accept = { capability: f.session.capability, hash: proposal.hash, idempotencyKey: randomUUID() };
    const route = `quote-proposals/${proposal.proposalId}/accept`;
    const whileHeld = await fence(t, f, step);
    assert.deepEqual(await whileHeld(route, accept), busy);
    assert.equal(f.signings(), 1);
    assert.deepEqual(await counts(f), { commands: 1, quotes: 1, sets: 1, renewals: 0 });
    const { rows } = await f.pool.query('SELECT count(*)::int n FROM cart_applications WHERE shop_id=$1', [f.shopId]);
    assert.equal(rows[0].n, 0);
    const accepted = await f.http(route, accept);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.ok((await accepted.json()).applicationId);
    assert.equal(f.signings(), 1);
    assert.deepEqual(await counts(f), { commands: 1, quotes: 1, sets: 1, renewals: 0 });
  });

test('a completed acceptance times out behind the shop fence and replays the original receipt', {
  skip: !connectionString,
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const proposal = await (await f.http('quote-proposals', f.body)).json();
  const accept = { capability: f.session.capability, hash: proposal.hash, idempotencyKey: randomUUID() };
  const route = `quote-proposals/${proposal.proposalId}/accept`;
  const accepted = await f.http(route, accept);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const original = await accepted.json();

  const whileHeld = await fence(t, f, 'findCompleted');
  assert.deepEqual(await whileHeld(route, accept), busy);

  const replay = await f.http(route, accept);
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.deepEqual(await replay.json(), original);
  assert.equal(f.signAttempts(), 1);
  assert.deepEqual(await counts(f), { commands: 1, quotes: 1, sets: 1, renewals: 0 });
});

test('a precommit decline times out behind the shop fence and the same key can finish the decline', {
  skip: !connectionString,
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const proposal = await (await f.http('quote-proposals', f.body)).json();
  const accept = { capability: f.session.capability, hash: proposal.hash, idempotencyKey: randomUUID() };
  const route = `quote-proposals/${proposal.proposalId}/accept`;
  const commands = () =>
    f.pool.query<{ declined_at: Date | null; application_id: string | null }>(
      "SELECT declined_at, application_id FROM buyer_commands WHERE shop_id=$1 AND kind='accept'",
      [f.shopId],
    );
  f.amount('11.00');

  const whileHeld = await fence(t, f, 'resolveBuyerAcceptance');
  assert.deepEqual(await whileHeld(route, accept), busy);
  assert.deepEqual((await commands()).rows, [{ declined_at: null, application_id: null }]);
  assert.equal(f.signAttempts(), 0);

  const declined = {
    status: 409,
    code: 'REVIEW_REQUIRED',
    retryable: undefined,
    retryAfter: null,
    acceptanceOutcome: 'declined',
  };
  assert.deepEqual(await failure(await f.http(route, accept)), declined);
  const terminal = (await commands()).rows;
  assert.equal(terminal.length, 1);
  assert.ok(terminal[0]?.declined_at);
  assert.equal(terminal[0].application_id, null);

  f.advance(1000);
  f.amount('10.00');
  assert.deepEqual(await failure(await f.http(route, accept)), declined);
  assert.deepEqual((await commands()).rows, terminal);
  assert.equal(f.signAttempts(), 0);
  assert.deepEqual(await counts(f), { commands: 1, quotes: 0, sets: 0, renewals: 0 });
});

async function sessionRows(f: Awaited<ReturnType<typeof fixture>>) {
  const { rows } = await f.pool.query<{ sessions: number; drafts: number; proposals: number; applied: number }>(
    `SELECT
       (SELECT count(*)::int FROM buyer_sessions WHERE shop_id=$1) sessions,
       (SELECT count(*)::int FROM design_drafts WHERE shop_id=$1) drafts,
       (SELECT count(*)::int FROM quote_proposals WHERE shop_id=$1) proposals,
       (SELECT count(*)::int FROM cart_applications WHERE shop_id=$1 AND status<>'PENDING') applied`,
    [f.shopId],
  );
  return rows[0];
}

test('a session, draft save, proposal or cart confirmation while the shop fence is held is 409 BUSY after 2 s', {
  skip: !connectionString,
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t);
  const whileHeld = await fence(t, f);
  const before = await sessionRows(f);
  assert.deepEqual(before, { sessions: 1, drafts: 0, proposals: 0, applied: 0 });

  assert.deepEqual(await whileHeld('sessions', {}), busy);
  assert.deepEqual(await sessionRows(f), before);
  const issued = await f.http('sessions', {});
  assert.equal(issued.status, 200, await issued.clone().text());
  assert.deepEqual(await sessionRows(f), { ...before, sessions: 2 });

  const id = randomUUID();
  const save = { capability: f.session.capability, expectedVersion: 0, group: f.group };
  assert.deepEqual(await whileHeld(`designs/${id}`, save, 'PUT'), busy);
  assert.deepEqual(await sessionRows(f), { ...before, sessions: 2 });
  const saved = await f.http(`designs/${id}`, save, 'PUT');
  assert.equal(saved.status, 200, await saved.clone().text());
  const stale = await f.http(`designs/${id}`, save, 'PUT');
  assert.deepEqual([stale.status, (await stale.json()).code], [409, 'CONFLICT'], 'version 0 is taken exactly once');
  assert.deepEqual(await sessionRows(f), { ...before, sessions: 2, drafts: 1 });

  assert.deepEqual(await whileHeld('quote-proposals', f.body), busy);
  assert.deepEqual(await sessionRows(f), { ...before, sessions: 2, drafts: 1 });
  const proposed = await f.http('quote-proposals', f.body);
  assert.equal(proposed.status, 200, await proposed.clone().text());
  const proposal = await proposed.json();
  assert.deepEqual(await sessionRows(f), { ...before, sessions: 2, drafts: 1, proposals: 1 });

  const accepted = await (
    await f.http(`quote-proposals/${proposal.proposalId}/accept`, {
      capability: f.session.capability,
      hash: proposal.hash,
      idempotencyKey: randomUUID(),
    })
  ).json();
  const confirmation = { capability: f.session.capability, fingerprint: 'observed', vector: accepted.buckets };
  const confirmRoute = `cart-applications/${accepted.applicationId}/confirm`;
  assert.deepEqual(await whileHeld(confirmRoute, confirmation), busy);
  assert.equal((await sessionRows(f))?.applied, 0);
  const confirmed = await f.http(confirmRoute, confirmation);
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.equal((await confirmed.json()).status, 'APPLIED');
  assert.equal((await sessionRows(f))?.applied, 1);
  assert.equal(f.signings(), 1);
});
