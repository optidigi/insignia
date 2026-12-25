import { SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import { ORDER_NOTE_MAX } from '@insignia/contracts';
import { withAdminDeadline } from '../admin-deadline.js';
export type OrderPresentationTarget = {
  orderId: string;
  lines: { orderLineId: string }[];
  /** Also reads the customer's order note, for a production sheet. */
  note?: boolean;
};
export type OrderCharges = {
  currency: string;
  /** Every line of the order before discounts, also a plain one. */
  lines: { unitPrice: string; quantity: number }[];
  discount: string;
  shipping: string;
  /** Null when the prices include it. */
  tax: string | null;
};
export type OrderPresentation = {
  orderName: string | null;
  /** Whether staff edited the order after it was placed. */
  edited: boolean;
  /** When the newest edit was made; null without one, or when Shopify's list of edits does not say for certain. */
  editedAt: string | null;
  /** The customer's order note: empty without one, null when it could not be read; absent when not asked for. */
  note?: string | null;
  /** What Shopify charged when the order was placed, as it wrote it; absent for an edited order or an incomplete answer. */
  charged?: OrderCharges;
  lines: {
    orderLineId: string;
    title: string | null;
    variantTitle: string | null;
    /** Without refunded and removed units; null when Shopify gave no usable count. */
    currentQuantity: number | null;
  }[];
};
const MONEY = 'presentmentMoney { amount currencyCode }';
/** No product or variant fields: Shopify may refuse those to staff without product access, and with them every name. */
const query = `query InsigniaOrderPresentation($id: ID!, $note: Boolean!) { order(id: $id) { id name edited note @include(if: $note) taxesIncluded totalDiscountsSet { ${MONEY} } totalShippingPriceSet { ${MONEY} } totalTaxSet { ${MONEY} } agreements(first: 100) { nodes { __typename happenedAt } pageInfo { hasNextPage } } lineItems(first: 250) { nodes { id title variantTitle quantity currentQuantity originalUnitPriceSet { ${MONEY} } } pageInfo { hasNextPage } } } }`;
const label = (value: unknown): string | null =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 512 &&
  ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? value
    : null;
/** Customer text with line breaks, not a label. Shopify answers `null` for no note; a missing field was not read. */
const noteText = (value: unknown): string | null =>
  value === null ? '' : typeof value === 'string' ? value.slice(0, ORDER_NOTE_MAX) : null;
/** Shopify refused only the order note: the rest of the answer still counts. */
const onlyNoteRefused = (errors: unknown): boolean =>
  Array.isArray(errors) &&
  errors.length > 0 &&
  errors.every(({ path } = {}) => Array.isArray(path) && path.join('.') === 'order.note');
/** `quantity` includes removed units, so it only bounds the current count and is never shown. */
const count = (current: unknown, ordered: unknown): number | null =>
  Number.isSafeInteger(current) &&
  Number.isSafeInteger(ordered) &&
  (current as number) >= 0 &&
  (current as number) <= (ordered as number)
    ? (current as number)
    : null;
/** A refund or a return makes an agreement too; only an edit moves the date. */
function newestEdit(agreements: unknown): string | null {
  const { nodes, pageInfo } = (agreements ?? {}) as {
    nodes?: { __typename?: unknown; happenedAt?: unknown }[];
    pageInfo?: { hasNextPage?: unknown };
  };
  if (!Array.isArray(nodes) || pageInfo?.hasNextPage !== false) return null;
  const edits = nodes
    .filter((node) => node?.__typename === 'OrderEditAgreement')
    .map(({ happenedAt }) => (typeof happenedAt === 'string' ? Date.parse(happenedAt) : Number.NaN));
  return edits.length && edits.every(Number.isFinite) ? new Date(Math.max(...edits)).toISOString() : null;
}
type ChargedOrder = {
  taxesIncluded?: unknown;
  totalDiscountsSet?: unknown;
  totalShippingPriceSet?: unknown;
  totalTaxSet?: unknown;
  lineItems: { nodes: { quantity: unknown; originalUnitPriceSet?: unknown }[]; pageInfo: { hasNextPage: boolean } };
};
function charges(order: ChargedOrder): OrderCharges | undefined {
  const money = (value: unknown) =>
    (value as { presentmentMoney?: { amount?: unknown; currencyCode?: unknown } } | null | undefined)?.presentmentMoney;
  const currency = money(order.totalShippingPriceSet)?.currencyCode;
  const amount = (value: unknown) => {
    const read = money(value);
    return typeof read?.amount === 'string' && read.currencyCode === currency ? read.amount : undefined;
  };
  const discount = amount(order.totalDiscountsSet);
  const shipping = amount(order.totalShippingPriceSet);
  const tax = order.taxesIncluded === true ? null : amount(order.totalTaxSet);
  if (typeof currency !== 'string' || order.lineItems.pageInfo.hasNextPage) return undefined;
  if (discount === undefined || shipping === undefined || tax === undefined) return undefined;
  const lines: OrderCharges['lines'] = [];
  for (const { quantity, originalUnitPriceSet } of order.lineItems.nodes) {
    const unitPrice = amount(originalUnitPriceSet);
    if (unitPrice === undefined || !Number.isSafeInteger(quantity)) return undefined;
    lines.push({ unitPrice, quantity: quantity as number });
  }
  return { currency, lines, discount, shipping, tax };
}
export async function readOrderPresentation(
  transport: { read(variables: Record<string, unknown>): Promise<unknown> },
  target: OrderPresentationTarget,
): Promise<OrderPresentation | null> {
  if (!/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(target.orderId) || target.lines.length > 250)
    throw new Error('Invalid order presentation target');
  const data = (await transport.read({ id: target.orderId, note: target.note === true })) as {
    order: null | {
      id: string;
      name: unknown;
      edited: unknown;
      note?: unknown;
      agreements: unknown;
      taxesIncluded?: unknown;
      totalDiscountsSet?: unknown;
      totalShippingPriceSet?: unknown;
      totalTaxSet?: unknown;
      lineItems: {
        nodes: {
          id: string;
          title: unknown;
          variantTitle: unknown;
          quantity: unknown;
          currentQuantity: unknown;
          originalUnitPriceSet?: unknown;
        }[];
        pageInfo: { hasNextPage: boolean };
      };
    };
  };
  const order = data?.order;
  if (order === null) return null;
  if (
    !order ||
    order.id !== target.orderId ||
    !Array.isArray(order.lineItems?.nodes) ||
    order.lineItems.nodes.length > 250 ||
    typeof order.lineItems.pageInfo?.hasNextPage !== 'boolean'
  )
    throw new Error('Invalid order presentation identity');
  const ids = new Set<string>();
  const lines: OrderPresentation['lines'] = [];
  for (const line of order.lineItems.nodes) {
    if (!line || typeof line.id !== 'string' || ids.has(line.id)) throw new Error('Invalid order line identity');
    ids.add(line.id);
    if (target.lines.some((item) => item.orderLineId === line.id))
      lines.push({
        orderLineId: line.id,
        title: label(line.title),
        variantTitle: label(line.variantTitle),
        currentQuantity: count(line.currentQuantity, line.quantity),
      });
  }
  // Anything but a clear `false` counts as edited: the counts then need a date and a match.
  const edited = order.edited !== false;
  const charged = edited ? undefined : charges(order);
  return {
    orderName: label(order.name),
    edited,
    editedAt: edited ? newestEdit(order.agreements) : null,
    ...(target.note && { note: noteText(order.note) }),
    ...(charged && { charged }),
    lines,
  };
}
const customizedQuery =
  'query InsigniaOrderCustomized($id: ID!) { order(id: $id) { id lineItems(first: 250) { nodes { customAttributes { key } lineItemGroup { customAttributes { key } } } pageInfo { hasNextPage } } } }';
/** Whether a line of the order carries an Insignia property; null when Shopify doesn't return the order. */
export async function readOrderCustomized(
  transport: { read(variables: Record<string, unknown>, query?: string): Promise<unknown> },
  orderId: string,
): Promise<boolean | null> {
  if (!/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(orderId)) throw new Error('Invalid order');
  type Attributes = { customAttributes: { key: string }[] };
  const { order } = (await transport.read({ id: orderId }, customizedQuery)) as {
    order: {
      id: string;
      lineItems: {
        nodes: (Attributes & { lineItemGroup: Attributes | null })[];
        pageInfo: { hasNextPage: boolean };
      };
    } | null;
  };
  if (order === null) return null;
  if (order?.id !== orderId) throw new Error('Invalid order identity');
  const customized = order.lineItems.nodes.some((line) =>
    [...line.customAttributes, ...(line.lineItemGroup?.customAttributes ?? [])].some(({ key }) =>
      key.startsWith('_insignia_'),
    ),
  );
  // A line that wasn't read can still be a customized one, so there is no "none" to give.
  if (!customized && order.lineItems.pageInfo.hasNextPage) throw new Error('Order lines incomplete');
  return customized;
}
/** A non-OK HTTP answer to an order presentation read; 401 means Shopify refused the online grant. */
export class OrderPresentationReadError extends Error {
  constructor(readonly status: number) {
    super('Order presentation read failed');
    this.name = 'OrderPresentationReadError';
  }
}
/** Read-only transport constructed only after online staff and installation checks. */
export function createOrderPresentationTransport(input: {
  shop: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}) {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(input.shop) || !input.accessToken)
    throw new Error('Invalid order transport scope');
  return {
    async read<T>(variables: Record<string, unknown>, document?: string): Promise<T> {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return withAdminDeadline(
        async (signal) => {
          const response = await (input.fetchImpl ?? fetch)(
            `https://${input.shop}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': input.accessToken },
              body: JSON.stringify({
                query:
                  document ??
                  (Array.isArray(variables.ids)
                    ? `query InsigniaOrderPresentations($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id name displayFulfillmentStatus currentTotalPriceSet { presentmentMoney { amount currencyCode } } } } }`
                    : query),
                variables,
              }),
              signal,
            },
          );
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new OrderPresentationReadError(response.status);
          }
          reader = response.body?.getReader();
          if (!reader) throw new Error('Order presentation response body missing');
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              bytes += part.value.byteLength;
              if (bytes > 1_000_000) throw new Error('Order presentation response too large');
              chunks.push(part.value);
            }
          } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
          } finally {
            reader.releaseLock();
          }
          const buffer = new Uint8Array(bytes);
          let offset = 0;
          for (const chunk of chunks) {
            buffer.set(chunk, offset);
            offset += chunk.byteLength;
          }
          let payload: { errors?: unknown; data?: unknown } | null;
          try {
            payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
          } catch {
            throw new Error('Order presentation JSON response invalid');
          }
          if (payload && typeof payload === 'object' && onlyNoteRefused(payload.errors)) {
            const { order } = (payload.data ?? {}) as { order?: { note?: unknown } | null };
            if (order) {
              delete order.note;
              delete payload.errors;
            }
          }
          if (!payload || typeof payload !== 'object' || payload.errors !== undefined || payload.data === undefined)
            throw new Error('Order presentation GraphQL response invalid');
          return payload.data as T;
        },
        'Order presentation read',
        () => {
          void reader?.cancel().catch(() => {});
        },
      );
    },
  };
}
