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
/** Shopify's input limit for the same cart. Shopify counts MessagePack, for input and output; the JSON measured here is
 * always larger (5 to 16% on a store), and that difference is the margin. */
const MAX_INPUT_BYTES = 128_000;
const rustLimit = (name: string) =>
  Number(
    new RegExp(`pub const ${name}: usize = ([0-9_]+);`)
      .exec(readFileSync(join(ROOT, 'crates/cart-authorization/src/capacity.rs'), 'utf8'))?.[1]
      ?.replaceAll('_', ''),
  );
const MAX_LABELLED_LINES = rustLimit('MAX_LABELLED_LINES'),
  MAX_OUTPUT_BYTES = rustLimit('MAX_OUTPUT_BYTES');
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
    const signed = payload.cart.lines.filter((line) => line.line),
      usual = signed.map((line) => (signed.length <= MAX_LABELLED_LINES ? (line.label?.value ?? null) : null));
    if (actualLabels.length) assert.deepEqual(actualLabels, labels ?? usual, `${target}/${name}`);
    if (prices) {
      const actual = operations.map((value) => {
        const expanded = record(record(value).lineExpand),
          item = record(array(expanded.expandedCartItems)[0]);
        return text(record(record(record(item.price).adjustment).fixedPricePerUnit).amount);
      });
      assert.deepEqual(actual, prices, `${target}/${name}`);
    }
    assert(result.instructions <= MAX_INSTRUCTIONS, `${target}/${name} takes ${result.instructions} instructions`);
    const outputJsonBytes = compact(result.output).length;
    assert(outputJsonBytes <= MAX_OUTPUT_BYTES, `${target}/${name} writes ${outputJsonBytes} bytes`);
    records.push({
      case: name,
      operations: operations.length,
      inputBytes,
      outputJsonBytes,
      instructions: result.instructions,
      memoryUsage: result.memoryUsage,
    });
  }
  const base = fixture(target),
    other = fixture(target, '65-signed-0-ordinary'),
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
    required(mixed.cart.lines[1]).line = { value: carrierOf(other, 64) };
    check(`two-sets-${label}`, mixed, rejected);
    const forged = structuredClone(valid),
      bytes = Buffer.from(carrierOf(valid, 1));
    bytes[236 + 30] = bytes[236 + 30] === 65 ? 66 : 65;
    required(forged.cart.lines[1]).line = { value: bytes.toString() };
    check(`forged-proof-${label}`, forged, rejected);
    const altered = structuredClone(valid);
    required(altered.cart.lines[1]).line = { value: 'bad' };
    check(`altered-${label}`, altered, rejected);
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
  check('64-plus-136', fixture(target, '64-signed-136-ordinary'), transform ? 64 : 0);
  check('65-over-cap-rejected', other, rejected);
  const elsewhere = fixture(target, 'other-country');
  check('other-country', elsewhere, transform ? 2 : 0, transform ? ['30.33', '30.34'] : undefined);
  const otherPrice = structuredClone(elsewhere),
    { cost } = required(otherPrice.cart.lines[1]);
  if (transform) cost.amountPerQuantity.amount = '25.01';
  else required(cost.subtotalAmount).amount = '25.01';
  check('other-country-other-garment-price', otherPrice, rejected);
  for (const signed of [32, 64]) {
    const plain = 200 - signed,
      accepted = transform ? signed : 0,
      refused = transform ? signed : 1;
    const managed = fixture(target, `${signed}-signed-${plain}-managed`);
    check(`${signed}-plus-${plain}-managed`, managed, accepted);
    // The heaviest cart that is refused: long titles, and subscriptions on the plain lines.
    const plainRequired = structuredClone(managed);
    for (const [index, line] of plainRequired.cart.lines.entries()) {
      if (!transform) line.merchandise.product.title = String(index).padStart(120, 'x');
      if (line.line) continue;
      line.merchandise.product.policy = { value: `${'1'.repeat(32)}:1:required` };
      line.sellingPlanAllocation = { sellingPlan: { id: 'gid://shopify/SellingPlan/12345678901' } };
    }
    check(`${signed}-plus-${plain}-required`, plainRequired, refused);
    plainRequired.cart.lines.reverse();
    check(`${plain}-required-plus-${signed}`, plainRequired, refused);
    for (const count of [1, signed]) {
      const off = structuredClone(plainRequired);
      off.cart.lines.reverse();
      for (const line of off.cart.lines.slice(0, count)) {
        line.merchandise.product.registration = { value: `${'1'.repeat(32)}:2:ready` };
        line.merchandise.product.policy = { value: `${'1'.repeat(32)}:2:optional` };
      }
      check(`${signed}-with-${count}-off-plus-${plain}-required`, off, refused);
      const beside = structuredClone(managed);
      for (const [index, line] of beside.cart.lines.slice(0, count).entries())
        Object.assign(line.merchandise.product, structuredClone(required(off.cart.lines[index]).merchandise.product));
      check(`${signed}-with-${count}-off-plus-${plain}-managed`, beside, refused);
    }
    const otherLocation = structuredClone(managed);
    otherLocation.cart.buyerIdentity = buyerOf('1');
    check(`${signed}-plus-${plain}-managed-other-company-location`, otherLocation, rejected);
  }
  if (!transform) {
    // Above 200 lines Shopify raises its limits with the number of lines.
    const large = fixture(target, '64-signed-136-managed');
    large.cart.lines.splice(0, 64);
    while (large.cart.lines.length < 201) large.cart.lines.push(structuredClone(required(large.cart.lines[0])));
    check('0-plus-201-managed', large, 0);
  }
  if (transform) {
    const named = structuredClone(base);
    required(named.cart.lines[0]).label = { value: 'Gepersonaliseerd: Voorkant, "Linkerborst"' };
    required(named.cart.lines[1]).label = { value: '_insignia_ref_v3: x' };
    check('labels', named, 2, ['30.33', '30.34'], ['Gepersonaliseerd: Voorkant, "Linkerborst"', null]);
  }
  const full = fixture(target, 'full-lines');
  check('500000-pieces-in-each-line', full, transform ? 2 : 0, transform ? ['30.33', '30.33'] : undefined);
  const overLine = required(full.cart.lines[0]);
  overLine.quantity = 500_001;
  if (!transform) required(overLine.cost.subtotalAmount).amount = '15165030.33';
  check('500001-pieces-in-one-line-rejected', full, rejected);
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
