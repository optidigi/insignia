import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { decodeHeaderV3, encodeHeaderV3, HEADER_V3_BYTES } from '@insignia/cart-authorization';
import { BuyerAcceptedCartSchema, BuyerCartItemsSchema } from '@insignia/contracts';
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
/** Accepts the fixture's design, as an Add does; returns its cart lines. */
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
/** What the new storefront asks: one answer per line. */
async function ask(f: Fixture, lines: Line[], capability = f.session.capability) {
  const response = await f.http('cart-state?items=1', { capability, lines });
  assert.equal(response.status, 200, await response.clone().text());
  return BuyerCartItemsSchema.parse(await response.json());
}
const states = ({ items }: Awaited<ReturnType<typeof ask>>) => items.map(({ key, state }) => `${key} ${state}`);
/** A line whose signed header claims another value; it is never valid. */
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
  // Browser files from before this change don't ask, and would refuse the new fields.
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
        { ...line, key: 'previous protocol', properties: { _insignia_member_v2: 'y'.repeat(30) } },
        forged(line, { ...otherSet(), keyId: 8 }, 'unknown key'),
      ]),
    ),
    [
      'other variant named',
      'altered named',
      'subscription named',
      'unreadable named',
      'empty named',
      'previous protocol gone',
      'unknown key gone',
    ],
  );
});

test('an own item stays until its artwork ends before new prices would, and is gone only once its price is over too (#1301)', {
  skip,
}, async (t) => {
  // Signed on day 0 and valid through day 2. The artwork's last whole day is day 5.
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
  // The old question said "renewable" here, and renewal then failed.
  const old = await (await f.http('cart-state', { capability: f.session.capability, lines })).json();
  assert.equal(old.renewable, true);
});

test('an own item whose price is still valid is named when its artwork ends too soon (#1301)', { skip }, async (t) => {
  // Artwork through day 3 allows signing on day 1; adding something on day 2 would need day 4.
  const f = await fixture(t, { artworkRetentionDays: 4 });
  await f.http('quote-proposals', f.body); // The first priced design keeps the session for its whole week.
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
