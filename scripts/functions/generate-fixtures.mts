import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AuthorizationSigner,
  type HeaderV3Claims,
  issueLineSetV3,
  type LineRecordV3,
} from '../../packages/cart-authorization/src/line-v3.ts';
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
  signLineSet: async (input) => ({
    keyId: 7,
    publicKeyFingerprint: 'synthetic-function-fixture',
    firstValidDay: 20800,
    lastValidDay: 20804,
    signature: sign(null, input.message, key),
  }),
};
const GENERATION = '1'.repeat(32);
/** Shop day 2026-12-15 is Unix day 20802; sets are valid through D+2. */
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
/** The garment's own unit price, before Transform sets the signed one. */
const GARMENT_MINOR = 2500n;
function cartLine(target: Target, id: string, quantity: number, unitMinor: bigint, carrier: string | null) {
  const line: FunctionLine = {
    id: `gid://shopify/CartLine/${id}`,
    quantity,
    line: carrier === null ? null : { value: carrier },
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
    line.label = null;
    line.cost.amountPerQuantity.amount = money(GARMENT_MINOR);
  } else line.cost.subtotalAmount = { amount: money(unitMinor * BigInt(quantity)), currencyCode: 'EUR' };
  return line;
}

function input(
  target: Target,
  lines: FunctionLine[],
  country: string,
  otherKeys: object[],
  companyLocationId?: string,
): FunctionInput {
  const config = {
    generationHex: GENERATION,
    epoch: 4,
    // Every shop has these numbers, for older Functions. The current ones don't read them.
    maxBuckets: 32,
    maxPhysicalQuantity: 10000,
    allowNoMarket: false,
    keys: [...otherKeys, { id: 7, publicHex: FIXTURE_PUBLIC_HEX, revoked: false, firstDay: 20800, lastDay: 20804 }],
  };
  return {
    cart: { buyerIdentity: buyerOf(companyLocationId), lines },
    localization: {
      country: { isoCode: country },
      ...(target === 'validation' ? { language: { isoCode: 'EN' } } : {}),
    },
    shop: { localTime: { date: FIXTURE_DATE }, publicConfig: { value: compact(config).toString() } },
    ...(target === 'validation' ? { buyerJourney: { step: 'CHECKOUT_COMPLETION' } } : {}),
  };
}

/** `managed` is the heaviest real cart: every line of a customizable product, the longest labels and all four keys
 * that the settings can hold. A store normally has one key, and two for the three days after a rotation. */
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
      baseMinor: GARMENT_MINOR.toString(),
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
    const other = await issueSet(
      [{ index: 0, variantId: FIXTURE_VARIANT, unitMinor: '3033', baseMinor: GARMENT_MINOR.toString() }],
      '4',
    );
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
  const others = [4, 5, 6].map((id) => ({
    id,
    publicHex: publicHex(syntheticKey(id)),
    revoked: false,
    firstDay: 20700,
    lastDay: 20804,
  }));
  return input(
    target,
    lines,
    options.country ?? 'DE',
    options.managed ? others : [],
    options.managed ? COMPANY_LOCATION : undefined,
  );
}

export const FIXTURES = {
  valid: (target: Target) =>
    generatedFixture(target, 2, 0, 1, {
      units: [3033n, 3034n],
      quantities: [2, 1],
      lineIds: ['9007199254740991', '9007199254740992'],
    }),
  '10-signed-190-ordinary': (target: Target) => generatedFixture(target, 10, 190),
  '64-signed-136-ordinary': (target: Target) => generatedFixture(target, 64, 136),
  '65-signed-0-ordinary': (target: Target) => generatedFixture(target, 64, 0, 1, { extraSet: true }),
  'full-lines': (target: Target) => generatedFixture(target, 2, 0, 500_000),
  'other-country': (target: Target) =>
    generatedFixture(target, 2, 0, 1, { units: [3033n, 3034n], quantities: [2, 1], country: 'FR' }),
  '32-signed-168-managed': (target: Target) => generatedFixture(target, 32, 168, 1, { country: 'FR', managed: true }),
  '64-signed-136-managed': (target: Target) => generatedFixture(target, 64, 136, 1, { country: 'FR', managed: true }),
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
