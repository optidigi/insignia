/** Replay real TypeScript carriers through both complete local Functions with independent exact-output expectations. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import accepted from '../../packages/cart-authorization/fixtures/accepted-quote-example.json' with { type: 'json' };
import vectors from '../../packages/cart-authorization/fixtures/cart-line-v3.json' with { type: 'json' };
import persisted from '../../packages/cart-authorization/fixtures/persisted-negative-vector.json' with { type: 'json' };
import { COMPANY_FLAGS_V3, PREFIX_V3_CHARS } from '../../packages/cart-authorization/src/line-v3.ts';
import { calculatedQueryCost } from './query-cost.mts';
import {
  array,
  buyerOf,
  compact,
  type FunctionInput,
  fixture,
  hash,
  invoke,
  money,
  publicConfig,
  type ReplayCase,
  ROOT,
  record,
  required,
  TARGETS,
  type Target,
  targetPaths,
  text,
  wire,
} from './runtime.mts';
export function makeInput(target: Target, entry: ReplayCase): FunctionInput {
  const input = fixture(target),
    header = entry.header,
    config = publicConfig(input.shop.publicConfig.value);
  config.generationHex = header.generationHex;
  config.epoch = header.epoch;
  config.maxBuckets = 32;
  config.maxPhysicalQuantity = 10000;
  config.keys = [
    {
      id: header.keyId,
      publicHex: vectors.publicHex,
      revoked: false,
      firstDay: vectors.context.keyFirstDay,
      lastDay: vectors.context.keyLastDay,
    },
  ];
  input.shop.publicConfig.value = compact(config).toString();
  input.shop.localTime.date = '2026-12-13';
  input.localization.country.isoCode = header.country;
  input.localization.market.id = `gid://shopify/Market/${header.marketId}`;
  input.cart.buyerIdentity = buyerOf(header.flags === COMPANY_FLAGS_V3 ? header.marketId : undefined);
  const model = required(input.cart.lines[0]);
  input.cart.lines = [];
  assert.equal(entry.records.length, entry.carriers.length, 'Complete carrier vector required');
  for (const [index, record] of entry.records.entries()) {
    const line = structuredClone(model);
    // Quantity is not signed: replay a quantity the issuer never saw.
    const quantity = BigInt(record.unitMinor) > 1n << 40n ? 1 : 1 + (index % 3);
    line.id = `gid://shopify/CartLine/${index + 1}`;
    line.line = { value: required(entry.carriers[index]) };
    line.legacy = null;
    line.quantity = quantity;
    line.merchandise.id = `gid://shopify/ProductVariant/${record.variantId}`;
    line.merchandise.product.policy = { value: `${header.generationHex}:1:required` };
    line.merchandise.product.registration = { value: `${header.generationHex}:1:ready` };
    line.cost.subtotalAmount ??= { currencyCode: header.currency };
    line.cost.amountPerQuantity.currencyCode = header.currency;
    if (target === 'validation') line.cost.subtotalAmount.amount = money(BigInt(quantity) * BigInt(record.unitMinor));
    else line.cost.amountPerQuantity.amount = money(record.baseMinor ?? '1');
    line.cost.subtotalAmount.currencyCode = header.currency;
    input.cart.lines.push(line);
  }
  for (let index = 0; index < entry.ordinaryLines; index++) {
    const line = structuredClone(model);
    line.id = `gid://shopify/CartLine/${entry.records.length + index + 1}`;
    line.line = null;
    line.legacy = null;
    line.quantity = 1;
    line.merchandise.id = `gid://shopify/ProductVariant/${100000 + index}`;
    line.merchandise.product.policy = null;
    line.merchandise.product.registration = null;
    line.cost.subtotalAmount ??= { currencyCode: header.currency };
    line.cost.amountPerQuantity.currencyCode = header.currency;
    line.cost.subtotalAmount.currencyCode = header.currency;
    if (target === 'validation') line.cost.subtotalAmount.amount = '10.00';
    input.cart.lines.push(line);
  }
  return input;
}
/** Historical v2 quote fixtures still feed reconciliation; their v2 carriers cannot run through v3 Functions. */
function validateSourceVectors() {
  assert.equal(vectors.version, 'cart-line-v3-vectors-v1');
  assert.equal(required(accepted.quote.economics.groups[0]).customizationUnitMinor, '-1');
  assert.deepEqual(
    accepted.quote.economics.lines.map((line) => line.unitPriceMinor),
    ['1', '0'],
  );
  assert.equal(accepted.quote.economics.version, 'm4-quote-economics-v1');
  for (const kind of ['groups', 'lines'] as const)
    for (const entry of accepted.quote.economics[kind]) {
      assert(!('canonicalIdentity' in entry));
      assert.equal(entry.canonicalIdentitySha256.length, 64);
    }
  assert(!JSON.stringify(accepted.quote).includes('"art"'));
  assert.equal(persisted.schemaVersion, 'm4-002-pg-persisted-vector-v1');
  assert.equal(persisted.quoteSha256, hash(compact(persisted.quote)));
  assert.equal(persisted.quoteEconomicsVersion, persisted.quote.economics.version);
  assert.equal(persisted.quoteEconomicsVersion, 'm4-quote-economics-v1');
  assert.equal(persisted.totalMinor, '1');
  assert.equal(persisted.quote.economics.totalMinor, '1');
  assert.deepEqual(persisted.lineUnitMinor, ['1', '0']);
  assert.deepEqual(
    persisted.quote.economics.lines.map((line) => line.unitPriceMinor),
    persisted.lineUnitMinor,
  );
  assert.equal(persisted.functionVector.header.quoteHex, persisted.quoteId.replaceAll('-', ''));
  assert.equal(persisted.functionVector.header.setHex, persisted.setId.replaceAll('-', ''));
  assert.deepEqual(
    persisted.functionVector.members.map((member) => member.unitMinor),
    persisted.lineUnitMinor,
  );
  assert(!JSON.stringify(persisted.quote).includes('"art"'));
}
export interface ProductionVectorEvidence {
  target: Target;
  case: string;
  expectedOperations: number;
  actualOperations: number;
  inputBytes: number;
  outputBytes: number;
  transformOutputUpperBytes: number | null;
  inputSha256: string;
  outputSha256: string;
  instructions: number;
  linearMemoryKiB: number;
  wasmSha256: string;
  wasmBytes: number;
  querySha256: string;
  queryBytes: number;
  calculatedQueryCost: number;
  queryCostStatus: string;
  stackBytes: null;
  stackStatus: string;
}
export function productionVectors(runner: string) {
  validateSourceVectors();
  const out = join(ROOT, '.m4-002-artifacts');
  mkdirSync(out, { recursive: true });
  const rows: ProductionVectorEvidence[] = [];
  function replay(target: Target, name: string, payload: FunctionInput, expectedCount: number, entry?: ReplayCase) {
    const result = invoke(target, payload, runner, out),
      output = result.output;
    assert.equal(output.operations.length, expectedCount, `${target}/${name}`);
    if (target === 'transform' && expectedCount) {
      assert(entry);
      assert.equal(entry.records.length, entry.carriers.length);
      const byCarrier = new Map(entry.carriers.map((carrier, index) => [carrier, index]));
      const expected: Record<string, unknown> = {};
      for (const line of payload.cart.lines) {
        if (!line.line) continue;
        const index = required(byCarrier.get(line.line.value)),
          record = required(entry.records[index]);
        expected[line.id] = {
          merchandiseId: `gid://shopify/ProductVariant/${record.variantId}`,
          quantity: 1,
          attributes: [{ key: '_insignia_ref_v3', value: required(entry.refs[index]) }],
          amount: money(record.unitMinor),
        };
      }
      const actual: Record<string, unknown> = {};
      for (const operation of output.operations) {
        const expanded = record(record(operation).lineExpand),
          items = array(expanded.expandedCartItems);
        assert.equal(items.length, 1, `${target}/${name}`);
        const item = record(items[0]);
        actual[text(expanded.cartLineId)] = {
          merchandiseId: item.merchandiseId,
          quantity: item.quantity,
          attributes: item.attributes,
          amount: record(record(record(item.price).adjustment).fixedPricePerUnit).amount,
        };
      }
      assert.deepEqual(actual, expected, `${target}/${name}`);
    }
    const actualCount = output.operations.length,
      outputBytes = compact(output).length,
      upper = 17 + 352 * actualCount + Math.max(0, actualCount - 1);
    if (target === 'transform') assert(outputBytes <= upper && upper <= 16000, `${name}: output capacity`);
    const paths = targetPaths(target);
    rows.push({
      target,
      case: name,
      expectedOperations: expectedCount,
      actualOperations: actualCount,
      inputBytes: compact(wire(target, payload)).length,
      outputBytes,
      transformOutputUpperBytes: target === 'transform' ? upper : null,
      inputSha256: hash(compact(wire(target, payload))),
      outputSha256: hash(compact(output)),
      instructions: result.instructions,
      linearMemoryKiB: result.memoryUsage,
      wasmSha256: hash(readFileSync(paths.wasm)),
      wasmBytes: statSync(paths.wasm).size,
      querySha256: hash(readFileSync(paths.query)),
      queryBytes: statSync(paths.query).size,
      calculatedQueryCost: calculatedQueryCost(readFileSync(paths.query, 'utf8'), readFileSync(paths.schema, 'utf8')),
      queryCostStatus: 'calculated from current Shopify Function field-cost table; not runner-measured',
      stackBytes: null,
      stackStatus: 'unmeasured: pinned runner exposes linear memory, not stack peak',
    });
  }
  const cases: ReplayCase[] = vectors.cases;
  for (const target of TARGETS)
    for (const entry of cases) {
      const base = makeInput(target, entry),
        count = entry.records.length;
      replay(target, entry.name, base, target === 'transform' ? count : 0, entry);
      const reordered = structuredClone(base);
      reordered.cart.lines.reverse();
      replay(target, `${entry.name}-reordered`, reordered, target === 'transform' ? count : 0, entry);
      const alterations: Record<string, (input: FunctionInput) => void> = {
        // Another country or Market refuses only a set without base prices; `countries` below covers the others.
        ...(entry.header.flags === 0 && {
          country: (input) => {
            input.localization.country.isoCode = entry.header.country === 'US' ? 'DE' : 'US';
          },
          market: (input) => {
            input.localization.market.id = 'gid://shopify/Market/43';
          },
        }),
        currency: (input) => {
          const cost = required(input.cart.lines[0]).cost,
            currency = entry.header.currency === 'USD' ? 'EUR' : 'USD';
          if (target === 'transform') cost.amountPerQuantity.currencyCode = currency;
          else required(cost.subtotalAmount).currencyCode = currency;
        },
        generation: (input) => {
          input.shop.publicConfig.value = input.shop.publicConfig.value.replace(
            entry.header.generationHex,
            '00'.repeat(16),
          );
        },
        epoch: (input) => {
          input.shop.publicConfig.value = input.shop.publicConfig.value.replace(
            `"epoch":${entry.header.epoch}`,
            `"epoch":${entry.header.epoch + 1}`,
          );
        },
        'missing-carrier': (input) => {
          required(input.cart.lines[0]).line = null;
        },
        'legacy-v2-line': (input) => {
          required(input.cart.lines[0]).legacy = { value: 'AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g' };
        },
        'expired-d-plus-3': (input) => {
          input.shop.localTime.date = '2026-12-16';
        },
        'wrong-variant': (input) => {
          required(input.cart.lines[0]).merchandise.id = 'gid://shopify/ProductVariant/999999';
        },
        'selling-plan': (input) => {
          required(input.cart.lines[0]).sellingPlanAllocation = { sellingPlan: { id: 'gid://shopify/SellingPlan/1' } };
        },
      };
      if (count > 1)
        // A split part may repeat an index only with the identical carrier: a different one on line 0's
        // index and variant rejects.
        alterations['different-carrier-same-index'] = (input) => {
          const first = required(input.cart.lines[0]),
            second = required(input.cart.lines[1]),
            value = required(first.line).value,
            at = PREFIX_V3_CHARS + 30;
          second.line = { value: `${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}` };
          second.merchandise.id = first.merchandise.id;
        };
      if (target === 'validation')
        alterations['wrong-price'] = (input) => {
          required(required(input.cart.lines[0]).cost.subtotalAmount).amount = '9.99';
        };
      for (const [label, mutate] of Object.entries(alterations)) {
        const changed = structuredClone(base);
        mutate(changed);
        // A line without its carrier is a plain product: the other designs keep their price, and Validation refuses.
        const priced = label === 'missing-carrier' ? count - 1 : 0;
        replay(target, `${entry.name}-${label}`, changed, target === 'transform' ? priced : 1, entry);
      }
      let changed = structuredClone(base),
        config = publicConfig(changed.shop.publicConfig.value);
      required(config.keys[0]).revoked = true;
      changed.shop.publicConfig.value = compact(config).toString();
      replay(target, `${entry.name}-revoked`, changed, target === 'transform' ? 0 : 1);
      changed = structuredClone(base);
      config = publicConfig(changed.shop.publicConfig.value);
      required(config.keys[0]).lastDay = vectors.context.keyFirstDay - 1;
      changed.shop.publicConfig.value = compact(config).toString();
      replay(target, `${entry.name}-key-out-of-window`, changed, target === 'transform' ? 0 : 1);
    }
  // Every shared negative vector also fails through both complete Functions.
  const five = required(vectors.cases.find((entry) => entry.name === 'five_lines'));
  for (const target of TARGETS)
    for (const negative of vectors.negatives) {
      const input = makeInput(target, five),
        model = required(input.cart.lines[0]);
      input.cart.lines = negative.lines.map((line, index) => {
        const next = structuredClone(model);
        next.id = `gid://shopify/CartLine/${index + 1}`;
        next.line = { value: line.carrier };
        next.merchandise.id = `gid://shopify/ProductVariant/${line.variantId}`;
        if (target === 'validation') required(next.cost.subtotalAmount).amount = money(line.observedUnitMinor);
        return next;
      });
      replay(target, `negative-${negative.name}`, input, target === 'transform' ? 0 : 1);
    }
  // Split signed lines (owner decision, 21 December 2026): every part is priced, or the cart rejects.
  for (const target of TARGETS)
    for (const split of vectors.splits) {
      const entry: ReplayCase = required(
        vectors.cases.find((c) => c.prefix === required(split.lines[0]).carrier.slice(0, PREFIX_V3_CHARS)),
      );
      const input = makeInput(target, entry),
        model = required(input.cart.lines[0]);
      input.cart.lines = split.lines.map((line, index) => {
        const next = structuredClone(model);
        next.id = `gid://shopify/CartLine/${index + 1}`;
        next.quantity = line.quantity;
        next.line = { value: line.carrier };
        next.merchandise.id = `gid://shopify/ProductVariant/${line.variantId}`;
        next.sellingPlanAllocation = line.sellingPlan ? { sellingPlan: { id: 'gid://shopify/SellingPlan/1' } } : null;
        if (target === 'validation')
          required(next.cost.subtotalAmount).amount = money(BigInt(line.quantity) * BigInt(line.observedUnitMinor));
        return next;
      });
      const priced = 'accept' in split || ('observedPriceOnly' in split && target === 'transform');
      replay(
        target,
        `split-${split.name}`,
        input,
        target === 'transform' ? (priced ? split.lines.length : 0) : priced ? 0 : 1,
        priced ? entry : undefined,
      );
    }
  // Another country or company location in the signed currency: Transform sees the garment's own price there, Validation the charged one.
  for (const target of TARGETS)
    for (const country of vectors.countries) {
      const entry: ReplayCase = required(
        vectors.cases.find((c) => c.prefix === required(country.lines[0]).carrier.slice(0, PREFIX_V3_CHARS)),
      );
      const input = makeInput(target, entry),
        model = required(input.cart.lines[0]);
      input.localization.country.isoCode = country.country;
      input.localization.market.id = `gid://shopify/Market/${country.marketId}`;
      input.cart.buyerIdentity = buyerOf('companyLocationId' in country ? country.companyLocationId : undefined);
      input.cart.lines = country.lines.map((line, index) => {
        const next = structuredClone(model);
        next.id = `gid://shopify/CartLine/${index + 1}`;
        next.quantity = 1;
        next.line = { value: line.carrier };
        next.merchandise.id = `gid://shopify/ProductVariant/${line.variantId}`;
        if (target === 'validation') required(next.cost.subtotalAmount).amount = money(line.chargedUnitMinor);
        else next.cost.amountPerQuantity.amount = money(line.garmentUnitMinor);
        return next;
      });
      const refused = target === 'transform' ? 0 : 1,
        accepted = target === 'transform' ? country.lines.length : 0;
      replay(target, `country-${country.name}`, input, country[target] ? accepted : refused, entry);
    }
  const manifest = {
    version: 1,
    sourceVectorsSha256: hash(readFileSync(join(ROOT, 'packages/cart-authorization/fixtures/cart-line-v3.json'))),
    acceptedQuoteExampleSha256: hash(
      readFileSync(join(ROOT, 'packages/cart-authorization/fixtures/accepted-quote-example.json')),
    ),
    pgPersistedQuoteVectorSha256: hash(
      readFileSync(join(ROOT, 'packages/cart-authorization/fixtures/persisted-negative-vector.json')),
    ),
    runnerSha256: hash(readFileSync(runner)),
    rows,
  };
  writeFileSync(join(out, 'production-vectors-replay.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    rows: rows.length,
    positive: rows.filter((row) => !row.case.includes('-')).length,
    vectorsSha256: manifest.sourceVectorsSha256,
    transformWasmSha256: required(rows.find((row) => row.target === 'transform')).wasmSha256,
    validationWasmSha256: required(rows.find((row) => row.target === 'validation')).wasmSha256,
  };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(productionVectors(text(process.env.INSIGNIA_FUNCTION_RUNNER)), null, 2));
