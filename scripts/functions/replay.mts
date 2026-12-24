/** Offline semantic replay of the actual built cart-line v3 Functions. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  array,
  buyerOf,
  compact,
  evidence,
  type FunctionInput,
  fixture,
  hash,
  invoke,
  ROOT,
  record,
  required,
  type Target,
  targetPaths,
  text,
  wire,
} from './runtime.mts';

/** Shopify's instruction limit for a cart of up to 200 lines. */
const MAX_INSTRUCTIONS = 11_000_000;
/** Shopify's input limit for the same cart: 128 kB. Over it, the Function doesn't run. */
const MAX_INPUT_BYTES = 128_000;
/** `MAX_LABELLED_LINES` in crates/cart-authorization/src/capacity.rs. */
const MAX_LABELLED_LINES = 24;
export type SemanticCase = {
  case: string;
  operations: number;
  inputBytes: number;
  outputJsonBytes: number;
  instructions: number;
  memoryUsage: number;
};
export type SemanticEvidence = {
  sourceSha256: string;
  querySha256: string;
  schemaSha256: string;
  rawWasmSha256: string;
  finalWasmSha256: string;
  rawWasmBytes: number;
  finalWasmBytes: number;
  cases: SemanticCase[];
};
function replayTarget(target: Target, runner: string): SemanticEvidence {
  const records: SemanticCase[] = [],
    transform = target === 'transform';
  /** `labels`: per operation, the unsigned text beside the signed reference (`key: value`), or null for none. */
  function check(
    name: string,
    payload: FunctionInput,
    expected: number,
    prices?: string[],
    labels?: (string | null)[],
  ) {
    const inputBytes = compact(wire(target, payload)).length;
    assert(inputBytes <= MAX_INPUT_BYTES, `${target}/${name} has ${inputBytes} bytes of input`);
    const result = invoke(target, payload, runner, join(targetPaths(target).extension, 'target')),
      operations = result.output.operations;
    assert.equal(operations.length, expected, `${target}/${name}`);
    const actualLabels = transform
      ? operations.map((value) => {
          const item = record(array(record(record(value).lineExpand).expandedCartItems)[0]),
            [reference, label, ...more] = array(item.attributes).map(record);
          assert.equal(required(reference).key, '_insignia_ref_v3', `${target}/${name}`);
          assert.equal(more.length, 0, `${target}/${name}`);
          return label ? `${text(label.key)}: ${text(label.value)}` : null;
        })
      : [];
    assert.deepEqual(actualLabels, labels ?? actualLabels.map(() => null));
    if (prices) {
      const actual = operations.map((value) => {
        const expanded = record(record(value).lineExpand),
          item = record(array(expanded.expandedCartItems)[0]);
        return text(record(record(record(item.price).adjustment).fixedPricePerUnit).amount);
      });
      assert.deepEqual(actual, prices, `${target}/${name}`);
    }
    assert(result.instructions <= MAX_INSTRUCTIONS, `${target}/${name} takes ${result.instructions} instructions`);
    records.push({
      case: name,
      operations: operations.length,
      inputBytes,
      outputJsonBytes: compact(result.output).length,
      instructions: result.instructions,
      memoryUsage: result.memoryUsage,
    });
  }
  const base = fixture(target),
    other = fixture(target, '33-signed-0-ordinary'),
    rejected = transform ? 0 : 1;
  const carrierOf = (input: FunctionInput, index: number) => required(required(input.cart.lines[index]).line).value;
  for (const step of transform ? [undefined] : ['CHECKOUT_INTERACTION', 'CHECKOUT_COMPLETION']) {
    const label = step ?? 'cart',
      valid = structuredClone(base);
    if (step) valid.buyerJourney = { step };
    check(`valid-${label}`, valid, transform ? 2 : 0, transform ? ['30.33', '30.34'] : undefined);
    const zero = structuredClone(valid);
    required(zero.cart.lines[0]).id = 'gid://shopify/CartLine/0';
    check(`canonical-zero-${label}`, zero, transform ? 2 : 0, transform ? ['30.33', '30.34'] : undefined);
    // Native theme edits: quantity change and removal keep each signed unit price.
    const changed = structuredClone(valid),
      first = required(changed.cart.lines[0]);
    first.quantity = 5;
    if (!transform) required(first.cost.subtotalAmount).amount = '151.65';
    check(`quantity-changed-${label}`, changed, transform ? 2 : 0, transform ? ['30.33', '30.34'] : undefined);
    const subset = structuredClone(valid);
    subset.cart.lines.pop();
    check(`one-line-subset-${label}`, subset, transform ? 1 : 0, transform ? ['30.33'] : undefined);
    const missing = structuredClone(valid);
    required(missing.cart.lines[1]).line = null;
    // A plain product takes no price from the designs beside it; Validation refuses the cart because of that product.
    check(`unmarked-required-${label}`, missing, 1, transform ? ['30.33'] : undefined);
    for (const [name, revision] of [
      ['required', 1],
      ['uncertain', 2],
    ] as const)
      for (const at of [0, 1, 2]) {
        const beside = structuredClone(valid),
          plain = structuredClone(required(valid.cart.lines[0]));
        plain.id = 'gid://shopify/CartLine/7';
        plain.line = null;
        plain.merchandise.product.policy = { value: `${'1'.repeat(32)}:${revision}:required` };
        beside.cart.lines.splice(at, 0, plain);
        check(`plain-${name}-at-${at}-${label}`, beside, transform ? 2 : 1, transform ? ['30.33', '30.34'] : undefined);
      }
    // A discount split line 0 in two: both lines carry its byte-identical carrier and variant (CART-LINE-V3 split lines).
    const split = structuredClone(valid),
      part = required(split.cart.lines[1]);
    part.line = { value: carrierOf(valid, 0) };
    if (!transform) required(part.cost.subtotalAmount).amount = '30.33';
    check(`split-${label}`, split, transform ? 2 : 0, transform ? ['30.33', '30.33'] : undefined);
    const sameIndex = structuredClone(valid),
      copied = Buffer.from(carrierOf(valid, 0));
    copied[236 + 30] = copied[236 + 30] === 65 ? 66 : 65;
    required(sameIndex.cart.lines[1]).line = { value: copied.toString() };
    check(`different-carrier-same-index-${label}`, sameIndex, rejected);
    const mixed = structuredClone(valid);
    required(mixed.cart.lines[1]).line = { value: carrierOf(other, 32) };
    check(`two-sets-${label}`, mixed, rejected);
    const legacy = structuredClone(valid);
    required(legacy.cart.lines[1]).legacy = { value: 'AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g' };
    check(`legacy-v2-line-${label}`, legacy, rejected);
    const forged = structuredClone(valid),
      bytes = Buffer.from(carrierOf(valid, 1));
    bytes[236 + 30] = bytes[236 + 30] === 65 ? 66 : 65;
    required(forged.cart.lines[1]).line = { value: bytes.toString() };
    check(`forged-proof-${label}`, forged, rejected);
    const altered = structuredClone(valid);
    required(altered.cart.lines[1]).line = { value: 'bad' };
    check(`altered-${label}`, altered, rejected);
    // A Shopify B2B customer buys for a company: this signed price is not the company's (#1228).
    const company = structuredClone(valid);
    company.cart.buyerIdentity = buyerOf('1');
    check(`company-buyer-${label}`, company, rejected);
    const companyPlain = structuredClone(company);
    for (const line of companyPlain.cart.lines) {
      line.line = null;
      line.merchandise.product.policy = null;
      line.merchandise.product.registration = null;
    }
    check(`company-buyer-ordinary-${label}`, companyPlain, 0);
    if (!transform) {
      const underpriced = structuredClone(valid);
      required(required(underpriced.cart.lines[0]).cost.subtotalAmount).amount = '60.64';
      check(`underpriced-${label}`, underpriced, 1);
      const unsigned = structuredClone(valid);
      for (const line of unsigned.cart.lines) line.line = null;
      check(`unsigned-required-${label}`, unsigned, 1);
      const plain = structuredClone(unsigned);
      for (const line of plain.cart.lines) line.merchandise.product.policy = { value: `${'1'.repeat(32)}:1:optional` };
      check(`unmarked-optional-plain-${label}`, plain, 0);
    }
  }
  if (!transform) {
    const repair = structuredClone(base);
    repair.buyerJourney = { step: 'CART_INTERACTION' };
    required(repair.cart.lines[0]).line = { value: 'bad' };
    check('cart-repair', repair, 0);
  }
  check('10-plus-190', fixture(target, '10-signed-190-ordinary'), transform ? 10 : 0);
  check('32-plus-168', fixture(target, '32-signed-168-ordinary'), transform ? 32 : 0);
  check('33-over-cap-rejected', other, rejected);
  // Signed with base prices in another country: the signed price only while every garment costs its signed base there.
  const elsewhere = fixture(target, 'other-country');
  check('other-country', elsewhere, transform ? 2 : 0, transform ? ['30.33', '30.34'] : undefined);
  const otherPrice = structuredClone(elsewhere),
    { cost } = required(otherPrice.cart.lines[1]);
  if (transform) cost.amountPerQuantity.amount = '25.01';
  else required(cost.subtotalAmount).amount = '25.01';
  check('other-country-other-garment-price', otherPrice, rejected);
  // A very heavy cart: a company buyer, another country, only Insignia products and the two keys of a rotation.
  // Its signed lines carry the longest label, which so many lines no longer get at checkout. Not covered: subscriptions on
  // its 168 other lines and a third key, from two rotations within three days (13% left in Transform with both on
  // 23 December 2026).
  const managed = fixture(target, '32-signed-168-managed');
  check('32-plus-168-managed', managed, transform ? 32 : 0);
  // The same cart when the 168 other products must be customized, are subscriptions and have different titles of 120
  // letters, for which Validation still has room (CART-LINE-V3.md, Product names).
  const plainRequired = structuredClone(managed);
  for (const [index, line] of plainRequired.cart.lines.entries()) {
    if (!transform) line.merchandise.product.title = String(index).padStart(120, 'x');
    if (line.line) continue;
    line.merchandise.product.policy = { value: `${'1'.repeat(32)}:1:required` };
    line.sellingPlanAllocation = { sellingPlan: { id: 'gid://shopify/SellingPlan/12345678901' } };
  }
  check('32-plus-168-required', plainRequired, transform ? 32 : 1);
  plainRequired.cart.lines.reverse();
  check('168-required-plus-32', plainRequired, transform ? 32 : 1);
  // The same heavy cart when customization was taken off the product of one design, or of all 32 (#1387). Validation names
  // them; Transform keeps the signed prices.
  for (const count of [1, 32]) {
    const off = structuredClone(plainRequired);
    off.cart.lines.reverse();
    for (const line of off.cart.lines.slice(0, count)) {
      line.merchandise.product.registration = { value: `${'1'.repeat(32)}:2:ready` };
      line.merchandise.product.policy = { value: `${'1'.repeat(32)}:2:optional` };
    }
    check(`32-with-${count}-off-plus-168-required`, off, transform ? 32 : 1);
    const beside = structuredClone(managed);
    for (const [index, line] of beside.cart.lines.slice(0, count).entries())
      Object.assign(line.merchandise.product, structuredClone(required(off.cart.lines[index]).merchandise.product));
    check(`32-with-${count}-off-plus-168-managed`, beside, transform ? 32 : 1);
  }
  const otherLocation = structuredClone(managed);
  otherLocation.cart.buyerIdentity = buyerOf('1');
  check('32-plus-168-managed-other-company-location', otherLocation, rejected);
  // The most lines that do get one.
  const labelled = structuredClone(managed),
    ordinary = required(labelled.cart.lines[199]);
  for (const line of labelled.cart.lines.slice(MAX_LABELLED_LINES, 32))
    Object.assign(line, structuredClone({ ...ordinary, id: line.id }));
  check(
    '24-plus-176-managed-labelled',
    labelled,
    transform ? MAX_LABELLED_LINES : 0,
    undefined,
    transform ? labelled.cart.lines.slice(0, MAX_LABELLED_LINES).map((line) => required(line.label).value) : undefined,
  );
  if (transform) {
    // The label is only copied: with or without a usable one, the price is the signed price.
    const named = structuredClone(base);
    required(named.cart.lines[0]).label = { value: 'Gepersonaliseerd: Voorkant, "Linkerborst"' };
    required(named.cart.lines[1]).label = { value: '_insignia_ref_v3: x' };
    check('labels', named, 2, ['30.33', '30.34'], ['Gepersonaliseerd: Voorkant, "Linkerborst"', null]);
  }
  check(
    '10000-physical-units',
    fixture(target, '10k-physical'),
    transform ? 2 : 0,
    transform ? ['30.33', '30.33'] : undefined,
  );
  const over = fixture(target, '10k-physical'),
    overLine = required(over.cart.lines[0]);
  overLine.quantity = 5001;
  if (!transform) required(overLine.cost.subtotalAmount).amount = '151680.33';
  check('10001-physical-units-rejected', over, rejected);
  const sourceFiles = [join(ROOT, 'crates/cart-authorization/src'), join(ROOT, `crates/cart-${target}/src`)].flatMap(
    (directory) =>
      readdirSync(directory)
        .filter((name) => name.endsWith('.rs'))
        .sort()
        .map((name) => join(directory, name)),
  );
  const sourceSha256 = hash(
    Buffer.concat(sourceFiles.flatMap((path) => [Buffer.from(`${relative(ROOT, path)}\0`), readFileSync(path)])),
  );
  const current = evidence(target);
  return {
    sourceSha256,
    querySha256: current.querySha256,
    schemaSha256: current.schemaSha256,
    rawWasmSha256: current.rawWasmSha256,
    finalWasmSha256: current.finalWasmSha256,
    rawWasmBytes: current.rawWasmBytes,
    finalWasmBytes: current.finalWasmBytes,
    cases: records,
  };
}
export function semanticReplay(runner: string): Record<Target, SemanticEvidence> {
  return { transform: replayTarget('transform', runner), validation: replayTarget('validation', runner) };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(semanticReplay(text(process.env.INSIGNIA_FUNCTION_RUNNER)), null, 2));
