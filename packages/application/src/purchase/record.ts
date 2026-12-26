import type { PurchaseBinding, PurchaseObservation, VerifiedOrder } from './model.js';

/** Pure decisions; the store owns the reads, their order, the locks and the writes. */

type RecordedLine = Omit<PurchaseBinding['lines'][number], 'productId'>;
export type RecordedPurchase = {
  installationGeneration: string;
  currency: string;
  originalTotalMinor: string;
  /** null on records from before the test flag was stored. */
  isTest: boolean | null;
  authorizationSetIds: readonly string[];
  lines: readonly RecordedLine[];
};

/** Staff edited the order but every recorded line keeps its design, variant and price: only counts differ, so
 * production goes on with Shopify's. */
export const ORDER_EDITED = 'ORDER_EDITED';

const isMarked = (line: VerifiedOrder['lines'][number]) =>
  line.attributes.some((attribute) => attribute.key.startsWith('_insignia_'));
const hasMarkers = (order: VerifiedOrder) => order.lines.some(isMarked);
const sameResource = (a: string | null, b: string) => a?.split('/').at(-1) === b.split('/').at(-1);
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

/** Without markers it is ordinary commerce and gets no record; a known purchase keeps reconciling. */
export function isOrdinaryOrder({ order, bindings }: Pick<PurchaseObservation, 'order' | 'bindings'>): boolean {
  return bindings.length === 0 && !hasMarkers(order);
}

export function purchaseInstallation(facts: {
  recorded: string | null;
  bound: string | null;
  active: string | null;
  reading: string;
  preInstall: boolean;
}): { generation: string; originUnverified: boolean } | null {
  const origin = facts.recorded ?? facts.bound ?? facts.active;
  if (origin !== null) return { generation: origin, originUnverified: false };
  // An order from before the first installation has markers another environment issued: never recorded.
  // Orders between two installations still record unbound.
  if (facts.preInstall) return null;
  // Not the active installation: that would reimport orders whose shop data was erased, so the store checks
  // every erasure of the shop for these.
  return { generation: facts.reading, originUnverified: true };
}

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

export function currentQuantities(order: VerifiedOrder, lines: readonly RecordedLine[]): Record<string, number> {
  return Object.fromEntries(
    order.lines
      .filter(({ lineId }) => lines.some(({ orderLineId }) => orderLineId === lineId))
      .map(({ lineId, currentQuantity }) => [lineId, currentQuantity]),
  );
}

export function purchaseOutcome(
  input: PurchaseObservation,
  recorded: RecordedPurchase | null,
): { exception: string | null; firstPaidAt: string | null } {
  const { order, bindings } = input;
  const bound = recorded !== null && recorded.authorizationSetIds.length > 0;
  // A later installation's refusal says nothing about an earlier checkout: the stored binding is kept, and
  // edits, markers and payment are still checked.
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
      // Units added on a line of their own have no recorded design.
      (order.edited && hasMarkers(order) && !sameCustomizedLines(order, recorded))
    )
      exception = 'UNSUPPORTED_ORDER_EDIT';
  }
  // An order edited before it was matched never is: its first counts are unknown.
  if (order.edited && !exception) exception = ORDER_EDITED;
  if (order.edited && !bound) exception = 'UNSUPPORTED_ORDER_EDIT';
  // A kept binding is as verified as a new one.
  return { exception, firstPaidAt: !exception && (bindings.length > 0 || keptBinding) ? input.firstPaidAt : null };
}
