import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { decodeHeaderV3, encodeHeaderV3, HEADER_V3_BYTES } from '@insignia/cart-authorization';
import { BuyerAcceptedCartSchema, BuyerCartItemsSchema } from '@insignia/contracts';
import { createPublicationRepository } from '../../../packages/database/dist/repositories/publication.js';
import { fixture } from './support/buyer-fixture.mts';

const skip = !process.env.DATABASE_URL;
const DAY = 86400000;
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Line = {
  key: string;
  variantId: string;
  quantity: number;
  properties: Record<string, string>;
  sellingPlan: string | null;
};
async function added(f: Fixture, key: string, body: object = {}): Promise<Line[]> {
  const proposed = await f.http('quote-proposals', { ...f.body, ...body });
  assert.equal(proposed.status, 200, await proposed.clone().text());
  const proposal = await proposed.json();
  const response = await f.http(`quote-proposals/${proposal.proposalId}/accept`, {
    capability: f.session.capability,
    ...body,
    ...('groups' in body ? { groups: undefined } : {}),
    hash: proposal.hash,
    idempotencyKey: randomUUID(),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return BuyerAcceptedCartSchema.parse(await response.json()).buckets.map((bucket, index) => ({
    ...bucket,
    key: `${key}${index}`,
    sellingPlan: null,
  }));
}
async function ask(f: Fixture, lines: Line[], capability = f.session.capability) {
  const response = await f.http('cart-state?items=1', { capability, lines });
  assert.equal(response.status, 200, await response.clone().text());
  return BuyerCartItemsSchema.parse(await response.json());
}
const states = ({ items }: Awaited<ReturnType<typeof ask>>) => items.map(({ key, state }) => `${key} ${state}`);
function forged(line: Line, change: Partial<ReturnType<typeof decodeHeaderV3>>, key: string): Line {
  const raw = Buffer.from(String(line.properties._insignia_line_v3), 'base64url');
  const header = decodeHeaderV3(raw.subarray(0, HEADER_V3_BYTES));
  const carrier = Buffer.concat([encodeHeaderV3({ ...header, ...change }), raw.subarray(HEADER_V3_BYTES)]);
  return { ...line, key, properties: { _insignia_line_v3: carrier.toString('base64url') } };
}
const otherSet = () => ({ setHex: randomUUID().replaceAll('-', '') });

test('one bad line no longer hides the good ones, and an old browser still gets the whole-cart refusal (#1301)', {
  skip,
}, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const [good] = await added(f, 'good');
  assert.ok(good);
  const day = decodeHeaderV3(
    Buffer.from(String(good.properties._insignia_line_v3), 'base64url').subarray(0, HEADER_V3_BYTES),
  ).validThroughDay;
  const old = forged(good, { ...otherSet(), validThroughDay: day - 5 }, 'old');
  const elsewhere = forged(good, otherSet(), 'elsewhere');
  const cart = [old, good, elsewhere];
  const answer = await ask(f, cart);
  assert.deepEqual(states(answer), ['old gone', 'good0 keep', 'elsewhere named']);
  assert.deepEqual(answer.groups, [f.group]);
  assert.deepEqual(
    answer.items.map(({ group }) => group),
    [undefined, 0, undefined],
    "nothing is told about another session's items",
  );
  assert.equal(answer.renewable, false);
  assert.equal((await f.http('cart-state', { capability: f.session.capability, lines: cart })).status, 409);
  const plain = await f.http('cart-state', { capability: f.session.capability, lines: [good] });
  assert.deepEqual(Object.keys(await plain.json()).sort(), [
    'groups',
    ...('labels' in answer ? ['labels'] : []),
    'quoteId',
    'renewable',
    'repairRequired',
  ]);
});

test('only what checkout certainly refuses is gone; a changed, paid or unreadable line is named (#1301)', {
  skip,
}, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const [line] = await added(f, 'line');
  assert.ok(line);
  const carrier = String(line.properties._insignia_line_v3);
  const altered = `${carrier.slice(0, -1)}${carrier.endsWith('A') ? 'B' : 'A'}`;
  assert.deepEqual(
    states(
      await ask(f, [
        { ...line, key: 'other variant', variantId: '999' },
        { ...line, key: 'altered', properties: { _insignia_line_v3: altered } },
        { ...line, key: 'subscription', sellingPlan: '7' },
        { ...line, key: 'unreadable', properties: { _insignia_line_v3: 'x'.repeat(300) } },
        { ...line, key: 'empty', properties: {} },
        forged(line, { ...otherSet(), keyId: 8 }, 'unknown key'),
      ]),
    ),
    [
      'other variant named',
      'altered named',
      'subscription named',
      'unreadable named',
      'empty named',
      'unknown key gone',
    ],
  );
});

test('an own item stays until its artwork ends before new prices would, and is gone only once its price is over too (#1301)', {
  skip,
}, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 6 });
  const lines = await added(f, 'mug');
  assert.deepEqual(states(await ask(f, lines)), ['mug0 keep']);
  f.advance(3 * DAY);
  const lapsed = await ask(f, lines);
  assert.deepEqual(states(lapsed), ['mug0 keep']);
  assert.equal(lapsed.renewable, true, 'day 3: new prices would last through day 5');
  f.advance(DAY);
  const late = await ask(f, lines);
  assert.deepEqual(states(late), ['mug0 gone']);
  assert.equal(late.renewable, false);
  assert.deepEqual(late.groups, [f.group], 'the design can still be opened to give it new artwork');
  const old = await (await f.http('cart-state', { capability: f.session.capability, lines })).json();
  assert.equal(old.renewable, true);
});

test('an own item whose price is still valid is named when its artwork ends too soon (#1301)', { skip }, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 4 });
  await f.http('quote-proposals', f.body);
  f.advance(DAY);
  const lines = await added(f, 'mug');
  f.advance(DAY);
  assert.deepEqual(states(await ask(f, lines)), ['mug0 named'], 'checkout still accepts it');
});

test('of two sets of this session the newest one stays, so quantities do not double (#1301)', { skip }, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const first = await added(f, 'first');
  f.advance(60_000);
  const second = await added(f, 'second', {
    groups: [{ ...f.group, variants: [{ variantId: '222', quantity: 3 }] }],
  });
  const answer = await ask(f, [...first, ...second]);
  assert.deepEqual(states(answer), ['first0 named', 'second0 keep']);
  assert.deepEqual(answer.groups[0]?.variants, [{ variantId: '222', quantity: 3 }]);
});

test('an item whose product is not customizable now is named, also after its price is over (#1301)', {
  skip,
}, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const lines = await added(f, 'mug');
  const effective = f.core.acceptedQuotes.getEffective;
  f.core.acceptedQuotes.getEffective = async () => null;
  assert.deepEqual(states(await ask(f, lines)), ['mug0 named']);
  f.advance(3 * DAY);
  assert.deepEqual(states(await ask(f, lines)), ['mug0 named'], 'the store may be publishing it again');
  f.core.acceptedQuotes.getEffective = effective;
  assert.deepEqual(states(await ask(f, lines)), ['mug0 keep']);
});

type Stage = 'working' | 'held' | 'done';
async function command(f: Fixture, configId: string, mode: 'required' | 'optional', stage: Stage) {
  const { shopId } = f;
  const operationId = randomUUID();
  const live = (
    await f.pool.query('SELECT effective_revision_id AS id FROM product_configs WHERE config_id=$1', [configId])
  ).rows[0].id;
  const revision = await f.core.configs.getRevision(shopId, live);
  assert.ok(revision);
  const { revisionContentHash: _hash, ...content } = revision.publishedValue as Record<string, unknown>;
  const publishedValue = { ...content, revisionId: operationId };
  await f.repo.createRevision({
    shopId,
    configId,
    revisionId: operationId,
    schemaVersion: revision.schemaVersion,
    publishedValue,
  });
  const step = (run: (repo: ReturnType<typeof createPublicationRepository>) => Promise<unknown>) =>
    f.db.transaction().execute((tx) => run(createPublicationRepository(tx)));
  const projection = { mode };
  await step((repo) =>
    repo.request({
      shopId,
      configId,
      operationId,
      revisionId: operationId,
      installationGeneration: '1',
      expectedProjection: projection,
    }),
  );
  if (stage === 'working') return;
  await step((repo) => repo.acknowledge(shopId, configId, operationId));
  await step((repo) => repo.observe({ shopId, configId, operationId, projection }));
  await step((repo) => repo.activate(shopId, configId, operationId));
}
async function otherSession(f: Fixture): Promise<string> {
  const response = await f.http('sessions', {});
  assert.equal(response.status, 200);
  return (await response.json()).capability;
}

for (const [stage, own, others] of [
  ['done', 'gone', 'gone'],
  ['working', 'named', 'named'],
] as const)
  test(`a take-off that is ${stage} makes this session's item ${own} and another session's ${others} (#1387)`, {
    skip,
  }, async (t) => {
    const f = await fixture(t, { artworkRetentionDays: 7 });
    const lines = await added(f, 'cap');
    const stranger = await otherSession(f);
    assert.deepEqual(states(await ask(f, lines)), ['cap0 keep']);
    assert.deepEqual(states(await ask(f, lines, stranger)), ['cap0 named']);
    await command(f, f.configId, 'optional', stage);
    assert.deepEqual(states(await ask(f, lines)), [`cap0 ${own}`]);
    const answer = await ask(f, lines, stranger);
    assert.deepEqual(states(answer), [`cap0 ${others}`]);
    assert.deepEqual(answer.groups, [], "nothing is told about another session's item");
  });

test('an item is named again while its product is published again after a take-off (#1387)', { skip }, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const lines = await added(f, 'cap');
  await command(f, f.configId, 'optional', 'done');
  assert.deepEqual(states(await ask(f, lines)), ['cap0 gone']);
  await command(f, f.configId, 'required', 'working');
  assert.deepEqual(states(await ask(f, lines)), ['cap0 named']);
});

test('of one signed set only the items of the product that is off are gone (#1387)', { skip }, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const { configId, group } = await f.secondProduct();
  const both = await added(f, 'item', { groups: [f.group, group] });
  const key = (variantId: string) => both.find((line) => line.variantId === variantId)?.key;
  const [cap, mug] = [key('222'), key('333')];
  assert.ok(cap && mug);
  const expected = (state: string) => both.map((line) => `${line.key} ${line.key === mug ? state : 'keep'}`);
  assert.deepEqual(states(await ask(f, both)), expected('keep'));
  await command(f, configId, 'optional', 'done');
  assert.deepEqual(states(await ask(f, both)), expected('gone'));
  const stranger = await otherSession(f);
  assert.deepEqual(
    states(await ask(f, both, stranger)),
    both.map((line) => `${line.key} ${line.key === mug ? 'gone' : 'named'}`),
  );
});

test('a line that is not exactly as it was signed stays named after a take-off (#1387)', { skip }, async (t) => {
  const f = await fixture(t, { artworkRetentionDays: 7 });
  const [line] = await added(f, 'cap');
  assert.ok(line);
  await command(f, f.configId, 'optional', 'done');
  const carrier = String(line.properties._insignia_line_v3);
  const altered = `${carrier.slice(0, -1)}${carrier.endsWith('A') ? 'B' : 'A'}`;
  assert.deepEqual(
    states(
      await ask(f, [
        { ...line, key: 'other variant', variantId: '999' },
        { ...line, key: 'altered', properties: { _insignia_line_v3: altered } },
        forged(line, otherSet(), 'unknown set'),
        { ...line, key: 'unreadable', properties: { _insignia_line_v3: 'x'.repeat(300) } },
      ]),
    ),
    ['other variant named', 'altered named', 'unknown set named', 'unreadable named'],
  );
});

test('a cart still holding the old lines beside 64 new ones keeps only the new ones', { skip }, async (t) => {
  const f = await fixture(t);
  f.release(64);
  const groups = Array.from({ length: 64 }, (_, index) => ({
    ...f.group,
    design: {
      placements: [
        {
          placementId: 'front',
          methodId: 'print',
          stepId: 'small',
          artwork: { kind: 'deferred', intentId: `later-${index}` },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '222', quantity: 2 }],
  }));
  const before = await added(f, 'old', { groups });
  f.advance(1000);
  const cart = [...before, ...(await added(f, 'new', { groups }))];
  const answer = await ask(f, cart);
  assert.deepEqual(
    states(answer),
    cart.map(({ key }) => `${key} ${key.startsWith('new') ? 'keep' : 'named'}`),
  );
  assert.equal(answer.groups.length, 64);
  assert.deepEqual(answer.groups, (await ask(f, cart.slice(64))).groups, 'the old lines don’t count twice');
  f.advance(3 * DAY);
  assert.equal((await ask(f, cart)).renewable, false, 'two sets never get new prices');
  // A discount can split every line of one set.
  const split = cart
    .slice(64)
    .flatMap((line) => ['a', 'b'].map((part) => ({ ...line, key: line.key + part, quantity: 1 })));
  const expired = await ask(f, split);
  assert.equal(expired.renewable, true);
  assert.deepEqual(expired.groups, answer.groups);
  const more = await f.http('cart-state?items=1', {
    capability: f.session.capability,
    lines: [...cart, { ...cart[0], key: 'one more' }],
  });
  assert.equal(more.status, 400);
});
