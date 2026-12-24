import type { PurchaseBinding, PurchaseObservation, VerifiedOrder } from './model.js';

/**
 * What the purchase store records for one observed order. Pure decisions over facts the store has read
 * under its locks; the store owns the reads, their order and the writes.
 */

/** The merchandise of one bound order line, as verified or as stored. */
type RecordedLine = Omit<PurchaseBinding['lines'][number], 'productId'>;
/** A purchase this shop already recorded, with the bindings and lines written when it was first bound. */
export type RecordedPurchase = {
  /** The installation the purchase belongs to. */
  installationGeneration: string;
  currency: string;
  originalTotalMinor: string;
  /** null on records from before the test flag was stored. */
  isTest: boolean | null;
  authorizationSetIds: readonly string[];
  lines: readonly RecordedLine[];
};

/**
 * Staff edited the order in Shopify, and every recorded line is still on it with its design: the same line, variant,
 * price and Insignia property. Only the counts may differ, so production can go on with Shopify's current ones.
 */
export const ORDER_EDITED = 'ORDER_EDITED';

const isMarked = (line: VerifiedOrder['lines'][number]) =>
  line.attributes.some((attribute) => attribute.key.startsWith('_insignia_'));
const hasMarkers = (order: VerifiedOrder) => order.lines.some(isMarked);
const sameResource = (a: string | null, b: string) => a?.split('/').at(-1) === b.split('/').at(-1);
/** The order still carries this line as it was bought: same variant and price, no selling plan, and unless edited the
 * same quantity. */
function carriedLine(order: VerifiedOrder, line: RecordedLine) {
  const actual = order.lines.find((item) => item.lineId === line.orderLineId);
  return actual &&
    sameResource(actual.variantId, line.variantId) &&
    (order.edited || actual.quantity === line.quantity) &&
    actual.originalUnitPriceMinor === line.unitPriceMinor &&
    actual.sellingPlanId === null
    ? actual
    : null;
}

/**
 * An order without Insignia markers is ordinary commerce: verification exceptions about it (such
 * as an edit) are not customization facts and must not create a record. A known purchase keeps
 * reconciling, so it can still record lost markers or edits.
 */
export function isOrdinaryOrder({ order, bindings }: Pick<PurchaseObservation, 'order' | 'bindings'>): boolean {
  return bindings.length === 0 && !hasMarkers(order);
}

/** The installation a purchase is recorded under, or null when the order is never recorded. */
export function purchaseInstallation(facts: {
  /** The installation of the purchase already on record. */
  recorded: string | null;
  /** The installation whose accepted quote the order is bound to. */
  bound: string | null;
  /** The installation that was active when the order was created. */
  active: string | null;
  /** The installation that read the order. */
  reading: string;
  /** The order was created before the shop's first installation. */
  preInstall: boolean;
}): { generation: string; originUnverified: boolean } | null {
  const origin = facts.recorded ?? facts.bound ?? facts.active;
  if (origin !== null) return { generation: origin, originUnverified: false };
  // An order created before the shop's first installation was never this app's to verify: its markers
  // name quotes another environment issued, so first discovery's look-back must not record it (§6.5).
  // Orders between two installations are not covered by this rule and still record unbound.
  if (facts.preInstall) return null;
  // Falling back to the active installation would reimport between-install orders after their former
  // shop data was erased, so the store checks every erasure of the shop for these.
  return { generation: facts.reading, originUnverified: true };
}

/** Every line of a new binding is on the order it binds, including its product. */
export function orderCarriesBinding(order: VerifiedOrder, binding: Pick<PurchaseBinding, 'lines'>): boolean {
  return binding.lines.every((line) => sameResource(carriedLine(order, line)?.productId ?? null, line.productId));
}

function bindingsChanged({ order, bindings }: PurchaseObservation, recorded: RecordedPurchase) {
  return (
    recorded.authorizationSetIds.length !== bindings.length ||
    recorded.authorizationSetIds.some((id) => !bindings.some((binding) => binding.authorizationSetId === id)) ||
    recorded.lines.some(
      (line) =>
        !bindings.some((binding) =>
          binding.lines.some(
            (x) =>
              x.orderLineId === line.orderLineId &&
              x.lineIndex === line.lineIndex &&
              x.variantId === line.variantId &&
              (order.edited || x.quantity === line.quantity) &&
              x.unitPriceMinor === line.unitPriceMinor,
          ),
        ),
    )
  );
}

function sameCustomizedLines(order: VerifiedOrder, recorded: RecordedPurchase) {
  const marked = order.lines.filter(isMarked);
  return (
    marked.length === recorded.lines.length &&
    marked.every(({ lineId }) => recorded.lines.some(({ orderLineId }) => orderLineId === lineId))
  );
}

/** What each recorded line of an edited order counts now, without refunded and removed units. */
export function currentQuantities(order: VerifiedOrder, lines: readonly RecordedLine[]): Record<string, number> {
  return Object.fromEntries(
    order.lines
      .filter(({ lineId }) => lines.some(({ orderLineId }) => orderLineId === lineId))
      .map(({ lineId, currentQuantity }) => [lineId, currentQuantity]),
  );
}

/** The exception to record with this observation, and the payment fact it may add. */
export function purchaseOutcome(
  input: PurchaseObservation,
  recorded: RecordedPurchase | null,
): { exception: string | null; firstPaidAt: string | null } {
  const { order, bindings } = input;
  const bound = recorded !== null && recorded.authorizationSetIds.length > 0;
  // An earlier installation already bound this order. A later installation's admission never vouches
  // for that earlier checkout (§5.5), so its refusal adds nothing: the stored binding is kept, and
  // edits, markers and payment are still checked below.
  const keptBinding =
    bound &&
    recorded.installationGeneration !== order.installationGeneration &&
    input.exception === 'CHECKOUT_ENFORCEMENT_UNVERIFIED';
  let exception = keptBinding ? null : input.exception;
  if (
    recorded &&
    (recorded.currency !== order.currency ||
      recorded.originalTotalMinor !== order.totalPriceMinor ||
      (recorded.isTest !== null && recorded.isTest !== order.test))
  )
    exception = 'UNSUPPORTED_ORDER_EDIT';
  if (bound) {
    if (!hasMarkers(order)) exception = 'CUSTOMIZATION_MARKERS_MISSING';
    if (
      recorded.lines.some((line) => !carriedLine(order, line)) ||
      (bindings.length > 0 && bindingsChanged(input, recorded)) ||
      // Every customized line is a recorded one: units added on a line of their own have no recorded design.
      (order.edited && hasMarkers(order) && !sameCustomizedLines(order, recorded))
    )
      exception = 'UNSUPPORTED_ORDER_EDIT';
  }
  // An order edited before it was matched to its design never is: its first counts are unknown.
  if (order.edited && !exception) exception = ORDER_EDITED;
  if (order.edited && !bound) exception = 'UNSUPPORTED_ORDER_EDIT';
  // A paid fact records only Shopify's payment; a kept binding is as verified as a new one.
  return { exception, firstPaidAt: !exception && (bindings.length > 0 || keptBinding) ? input.firstPaidAt : null };
}
