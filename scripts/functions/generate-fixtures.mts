/** Reproduce local-only cart-line v3 Function fixtures from a labelled synthetic key; no runtime credentials. */
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type HeaderV3Claims,
  issueLineSetV3,
  type LineRecordV3,
} from '../../packages/cart-authorization/src/line-v3.ts';
import type { AuthorizationSigner } from '../../packages/cart-authorization/src/whole-quote.ts';
import {
  buyerOf,
  compact,
  type FunctionInput,
  type FunctionLine,
  money,
  ROOT,
  TARGETS,
  type Target,
} from './runtime.mts';

// Never use these synthetic seeds for runtime keys.
const syntheticKey = (seed: number) =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]),
    format: 'der',
    type: 'pkcs8',
  });
const publicHex = (key: KeyObject) =>
  createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const key = syntheticKey(1);
export const FIXTURE_PUBLIC_HEX = publicHex(key);
const signer: AuthorizationSigner = {
  signWholeQuote: async (input) => ({
    keyId: 7,
    publicKeyFingerprint: 'synthetic-function-fixture',
    firstValidDay: 20800,
    lastValidDay: 20804,
    signature: sign(null, input.message, key),
  }),
};
const GENERATION = '1'.repeat(32);
/** Fixture shop day 2026-12-15 = Unix day 20802; issued that day, valid through D+2. */
export const FIXTURE_DATE = '2026-12-15';
const ISSUED_DAY = 20802;
export const FIXTURE_VARIANT = '9007199254740993';

export async function issueSet(records: LineRecordV3[], setByte = '3', companyLocationId?: string) {
  const claims: HeaderV3Claims = {
    keyId: 7,
    generationHex: GENERATION,
    epoch: 4,
    quoteHex: '2'.repeat(32),
    setHex: setByte.repeat(32),
    currency: 'EUR',
    exponent: 2,
    country: 'DE',
    marketId: '42',
    ...(companyLocationId && { companyLocationId }),
    validThroughDay: ISSUED_DAY + 2,
  };
  return issueLineSetV3(claims, records, ISSUED_DAY, signer);
}

const COMPANY_LOCATION = '5210341642';
/** The garment's own unit price on every fixture line, before Transform sets the signed one. */
const GARMENT_MINOR = 2500n;
function cartLine(target: Target, id: string, quantity: number, unitMinor: bigint, carrier: string | null) {
  const line: FunctionLine = {
    id: `gid://shopify/CartLine/${id}`,
    quantity,
    line: carrier === null ? null : { value: carrier },
    legacy: null,
    cost: { amountPerQuantity: { currencyCode: 'EUR' } },
    sellingPlanAllocation: null,
    merchandise: {
      __typename: 'ProductVariant',
      id: `gid://shopify/ProductVariant/${FIXTURE_VARIANT}`,
      product: {
        registration: carrier === null ? null : { value: `${GENERATION}:1:ready` },
        policy: carrier === null ? null : { value: `${GENERATION}:1:required` },
      },
    },
  };
  if (target === 'transform') {
    line.label = null; // Last, as in the query: the order of an object's fields changes what reading them costs.
    line.cost.amountPerQuantity.amount = money(GARMENT_MINOR);
  } else line.cost.subtotalAmount = { amount: money(unitMinor * BigInt(quantity)), currencyCode: 'EUR' };
  return line;
}

function input(
  target: Target,
  lines: FunctionLine[],
  maxBuckets: number,
  country: string,
  otherKeys: object[],
  companyLocationId?: string,
): FunctionInput {
  const config = {
    generationHex: GENERATION,
    epoch: 4,
    maxBuckets,
    maxPhysicalQuantity: 10000,
    allowNoMarket: false,
    keys: [...otherKeys, { id: 7, publicHex: FIXTURE_PUBLIC_HEX, revoked: false, firstDay: 20800, lastDay: 20804 }],
  };
  return {
    cart: { buyerIdentity: buyerOf(companyLocationId), lines },
    localization: {
      country: { isoCode: country },
      ...(target === 'validation' ? { language: { isoCode: 'EN' } } : {}),
      market: { id: 'gid://shopify/Market/42' },
    },
    shop: { localTime: { date: FIXTURE_DATE }, publicConfig: { value: compact(config).toString() } },
    ...(target === 'validation' ? { buyerJourney: { step: 'CHECKOUT_COMPLETION' } } : {}),
  };
}

/**
 * `count` signed lines (one set, same real variant, unit 30.33 except the valid fixture) at `quantity`,
 * then `ordinary` unmanaged lines. `extraSet` adds one more customized line from a second set
 * (the 33-line over-cap case). `country` signs base prices for a set issued in DE and lets a buyer in that country check out.
 * `managed` is a very heavy real cart: a company buyer, UUID line IDs, the longest label Transform copies on every signed line, ordinary
 * lines of products published with Insignia too, and the two keys of a rotation. A store normally has one key; after a rotation the outgoing one stays for its last three days.
 */
export async function generatedFixture(
  target: Target,
  count: number,
  ordinary: number,
  quantity = 1,
  options: {
    units?: bigint[];
    quantities?: number[];
    lineIds?: string[];
    extraSet?: boolean;
    maxBuckets?: number;
    country?: string;
    managed?: boolean;
  } = {},
): Promise<FunctionInput> {
  const units = options.units ?? Array.from({ length: count }, () => 3033n);
  const lineId = (index: number) =>
    options.managed ? `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` : String(index);
  const issued = await issueSet(
    units.map((unit, index) => ({
      index,
      variantId: FIXTURE_VARIANT,
      unitMinor: unit.toString(),
      ...(options.country && { baseMinor: GARMENT_MINOR.toString() }),
    })),
    undefined,
    options.managed ? COMPANY_LOCATION : undefined,
  );
  const lines = issued.carriers.map((carrier, index) =>
    cartLine(
      target,
      options.lineIds?.[index] ?? lineId(index),
      options.quantities?.[index] ?? quantity,
      units[index] ?? 0n,
      carrier,
    ),
  );
  if (options.managed && target === 'transform')
    for (const line of lines) line.label = { value: `Customized: ${'x'.repeat(120 - 'Customized: '.length)}` };
  if (options.extraSet) {
    const other = await issueSet([{ index: 0, variantId: FIXTURE_VARIANT, unitMinor: '3033' }], '4');
    lines.push(cartLine(target, String(count), quantity, 3033n, other.carriers[0] ?? ''));
  }
  for (let index = 0; index < ordinary; index++) {
    const line = cartLine(target, lineId(count + 1 + index), 1, 1000n, null);
    if (options.managed) {
      line.merchandise.product.registration = { value: `${GENERATION}:1:ready` };
      line.merchandise.product.policy = { value: `${GENERATION}:1:optional` };
    }
    lines.push(line);
  }
  const outgoing = { id: 6, publicHex: publicHex(syntheticKey(2)), revoked: false, firstDay: 20700, lastDay: 20804 };
  return input(
    target,
    lines,
    options.maxBuckets ?? Math.max(count, 2),
    options.country ?? 'DE',
    options.managed ? [outgoing] : [],
    options.managed ? COMPANY_LOCATION : undefined,
  );
}

export const FIXTURES = {
  // Two designs on one real variant at different unit prices; quantities 2 and 1.
  valid: (target: Target) =>
    generatedFixture(target, 2, 0, 1, {
      units: [3033n, 3034n],
      quantities: [2, 1],
      lineIds: ['9007199254740991', '9007199254740992'],
      maxBuckets: 10,
    }),
  '10-signed-190-ordinary': (target: Target) => generatedFixture(target, 10, 190),
  '32-signed-168-ordinary': (target: Target) => generatedFixture(target, 32, 168),
  // 33 customized lines cannot be one set (32-line cap); 32 from one set plus one from another must reject.
  '33-signed-0-ordinary': (target: Target) => generatedFixture(target, 32, 0, 1, { extraSet: true, maxBuckets: 32 }),
  '10k-physical': (target: Target) => generatedFixture(target, 2, 0, 5000),
  // Signed with base prices in DE, checked out from FR at the same garment prices.
  'other-country': (target: Target) =>
    generatedFixture(target, 2, 0, 1, { units: [3033n, 3034n], quantities: [2, 1], country: 'FR' }),
  '32-signed-168-managed': (target: Target) => generatedFixture(target, 32, 168, 1, { country: 'FR', managed: true }),
} as const;

export async function generateFixtures(checkOnly = false): Promise<void> {
  for (const target of TARGETS)
    for (const [name, make] of Object.entries(FIXTURES)) {
      const path = join(ROOT, `crates/cart-${target}/fixtures/${name}.json`),
        bytes = Buffer.concat([compact(await make(target)), Buffer.from('\n')]);
      if (checkOnly) assert.deepEqual(readFileSync(path), bytes, `Synthetic fixture drift: ${path}`);
      else writeFileSync(path, bytes);
    }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await generateFixtures(process.argv.includes('--check'));
