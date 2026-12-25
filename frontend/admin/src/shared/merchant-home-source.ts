import { PurchaseStatisticsSchema } from '@insignia/contracts';
import { z } from 'zod';
import { needsReview } from './artwork-status.ts';
import {
  type HomeGuidance,
  type HomeGuidanceStepId,
  type HomeOrdersPanel,
  type HomeProductsPanel,
  type HomeSetup,
  type HomeStatistics,
  homeGuidanceStepIds,
} from './merchant-home.ts';
import { PurchaseListViewSchema } from './purchase-presentation.ts';
import { hasRefunded, nothingToMake, remainingTotal } from './purchase-remaining.ts';
import { offsetCalendarDay, orderCalendarDay, orderDayBoundary } from './purchase-view.ts';
import { type ThemeSetupStatus, themeConnected } from './storefront-setup.ts';

const productsSchema = z.object({
  products: z
    .array(
      z.object({
        id: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/),
        title: z.string().min(1).max(512),
        imageUrl: z.string().nullable().optional(),
      }),
    )
    .max(100),
  nextCursor: z.string().nullable(),
});
type ReadyProducts = Extract<HomeProductsPanel, { state: 'ready' }>;
/** Whether a page of products holds any, or a later page may. */
export function homeHasProducts(input: unknown): boolean {
  const page = productsSchema.parse(input);
  return page.products.length > 0 || page.nextCursor !== null;
}
/**
 * Home's products from the newest drafts, whether any product is published, and whether the store has products at
 * all. An unanswered fact is undefined and never establishes absence.
 */
export function homeProductsFromResponse(
  input: unknown,
  hasPublishedProduct: boolean | undefined,
  storeHasProducts: boolean | undefined,
): ReadyProducts {
  const page = productsSchema.parse(input);
  return {
    state: 'ready',
    catalog:
      homeHasProducts(input) || hasPublishedProduct
        ? 'configured'
        : hasPublishedProduct === undefined || storeHasProducts === undefined
          ? 'unknown'
          : storeHasProducts
            ? 'unconfigured'
            : 'no-products',
    drafts: page.products.slice(0, 3).map((p) => ({
      id: p.id,
      title: p.title,
      href: `/admin/products/${p.id.split('/').at(-1)}/config`,
      ...(p.imageUrl?.startsWith('https://') ? { thumbnail: p.imageUrl } : {}),
    })),
    canConfigure: true,
    ...(hasPublishedProduct === undefined ? {} : { hasPublishedProduct }),
  };
}

export function homeOrdersFromResponse(input: unknown, now = Date.now()): Extract<HomeOrdersPanel, { state: 'ready' }> {
  const page = PurchaseListViewSchema.parse(input);
  if (page.items.length === 0 && page.nextCursor !== null) throw new Error('Incomplete order page');
  const timeZone = page.timeZone ?? 'UTC';
  return {
    state: 'ready',
    // This is a bounded recent list, not a full attention queue. The list DTO has no precise recovery reason.
    tasks: [],
    timeZone,
    hasMore: page.nextCursor !== null || page.items.length > 5,
    ...(page.lookingForOrders && { lookingForOrders: true }),
    items: page.items.slice(0, 5).map((order) => {
      const groups = order.groups.filter((group) => !nothingToMake(group.variants));
      const expired =
        // Without lines the order was never matched to its design, so there is no artwork to ask for (spec §5.5).
        order.lines.length === 0 ||
        order.artworkState === 'ERASED' ||
        groups.some(
          (group) =>
            Date.parse(group.payloadExpiresAt) <= now ||
            group.placements.some((p) => p.expired || (!!p.currentExpiresAt && Date.parse(p.currentExpiresAt) <= now)),
        );
      const ready =
        order.lines.length > 0 &&
        groups.length > 0 &&
        groups.every(
          (group) =>
            group.placements.length > 0 && group.placements.every((p) => p.currentAssetId && p.currentExpiresAt),
        );
      const productTitles = [
        ...new Set(order.lines.map((line) => line.title ?? publishedTitle(order, line.productId))),
      ];
      const orderNumber = order.orderId.split('/').at(-1) || order.orderId;
      return {
        id: order.purchaseId,
        ...(order.orderName !== null && order.orderName !== undefined ? { orderName: order.orderName } : {}),
        orderNumber,
        href: `/admin/orders/${order.purchaseId}`,
        productTitles,
        orderCreatedAt: order.orderCreatedAt,
        itemCount: remainingTotal(order.lines),
        ...(hasRefunded(order.lines) ? { refunded: true as const } : {}),
        ...(order.cancelledAt
          ? { status: 'cancelled' as const }
          : nothingToMake(order.lines)
            ? {}
            : {
                status: order.beingMatched
                  ? ('checking' as const)
                  : expired
                    ? ('expired' as const)
                    : ready
                      ? ('artwork-ready' as const)
                      : ('artwork-needed' as const),
              }),
        ...(order.isTest === true ? { test: true } : {}),
        ...(needsReview(order) ? { needsReview: true as const } : {}),
      };
    }),
  };
}

/** The list has no Shopify line titles, but each design keeps the product title it was published with. */
function publishedTitle(
  order: z.infer<typeof PurchaseListViewSchema>['items'][number],
  productId: string,
): string | null {
  const titles = order.groups
    .filter((group) => group.productId === productId)
    .map((group) => group.presentation?.selectedSetup?.product.title.trim());
  return titles.find(Boolean) ?? null;
}

function exactItemCount(lines: readonly { quantity: number }[]): bigint {
  return lines.reduce((total, line) => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new Error('Invalid customized item quantity');
    return total + BigInt(line.quantity);
  }, 0n);
}

export function homeSetupFromTheme(input: ThemeSetupStatus, hasPublishedProduct: boolean): HomeSetup | undefined {
  if (themeConnected(input))
    return hasPublishedProduct
      ? {
          initiallyCollapsed: true,
          tasks: [
            {
              id: 'test',
              kind: 'test',
              state: 'pending',
              action: { href: '/admin/products' },
            },
          ],
        }
      : undefined;
  const knownMissing = input === 'available';
  return {
    initiallyCollapsed: false,
    tasks: [
      {
        id: 'storefront',
        kind: 'storefront',
        reason: knownMissing ? 'disabled' : 'check',
        state: knownMissing ? 'pending' : 'unknown',
        action: { href: '/admin/settings/storefront' },
      },
    ],
  };
}

const SetupStatusSchema = z.strictObject({
  hasPublishedProduct: z.boolean(),
  /** While a product is published: when this installation's first one went live. */
  firstPublishedAt: z.iso.datetime().optional(),
  /** While a new store's checkout Functions are in their wait (spec §6.2): when a publish can succeed. */
  storePreparingUntil: z.iso.datetime().optional(),
});

/** Store-wide setup facts from Insignia's own database and known state (`/api/admin/setup-status`). */
export function homeSetupStatusFromResponse(input: unknown): z.infer<typeof SetupStatusSchema> {
  return SetupStatusSchema.parse(input);
}

const FIRST_DAY_MS = 24 * 60 * 60 * 1000;
/** On the day its first product goes live, a store is still being set up. */
export const firstDayOver = (firstPublishedAt: string | undefined, now = Date.now()) =>
  firstPublishedAt !== undefined && now - Date.parse(firstPublishedAt) > FIRST_DAY_MS;

/** Getting-started steps the store itself proves done; an unknown observation never counts. The test step is
 * done once the store has recorded a customized order, test orders included (owner, 18 November 2026). */
export function homeObservedGuidanceSteps(
  theme: ThemeSetupStatus,
  hasPublishedProduct: boolean,
  hasRecordedOrder = false,
): HomeGuidanceStepId[] {
  const done: Record<HomeGuidanceStepId, boolean> = {
    product: hasPublishedProduct,
    storefront: themeConnected(theme),
    test: hasRecordedOrder,
    // Shopify doesn't tell whether the card is pinned; the merchant ticks this one.
    'order-card': false,
  };
  return homeGuidanceStepIds.filter((step) => done[step]);
}

/** Merchant acknowledgements and observed facts form one completed list, in step order. */
export function homeGuidanceWithObservedSteps(
  guidance: { dismissed: boolean; completedSteps: HomeGuidanceStepId[] },
  observedSteps: HomeGuidanceStepId[],
): HomeGuidance {
  return {
    dismissed: guidance.dismissed,
    completedSteps: homeGuidanceStepIds.filter(
      (step) => guidance.completedSteps.includes(step) || observedSteps.includes(step),
    ),
    observedSteps,
  };
}

/** Exact metrics are available from this bounded read only when the entire collection was returned. */
export function homeStatisticsFromResponse(input: unknown, now = Date.now()): HomeStatistics | undefined {
  const page = PurchaseListViewSchema.parse(input);
  if (page.nextCursor !== null) return undefined;
  const timeZone = page.timeZone ?? 'UTC';
  const today = orderCalendarDay(new Date(now), timeZone);
  const startDay = offsetCalendarDay(today, -29);
  const start = Date.parse(orderDayBoundary(startDay, timeZone));
  const inPeriod = page.items.filter(
    (order) => Date.parse(order.orderCreatedAt) >= start && Date.parse(order.orderCreatedAt) <= now,
  );
  // Owner decision, 18 November 2026: test orders count; cancelled orders do not.
  const orders = inPeriod.filter((order) => order.cancelledAt === null);
  let items: bigint;
  try {
    items = orders.reduce((total, order) => total + exactItemCount(order.lines), 0n);
  } catch {
    return undefined;
  }
  const dailySeries = (firstDay: string, collection: typeof orders) =>
    Array.from({ length: 30 }, (_, index) => {
      const date = offsetCalendarDay(firstDay, index);
      const daily = collection.filter((order) => orderCalendarDay(new Date(order.orderCreatedAt), timeZone) === date);
      return {
        date,
        customizedOrders: daily.length,
        customizedItems: daily.reduce((total, order) => total + exactItemCount(order.lines), 0n),
        productsOrdered: new Set(daily.flatMap((order) => order.lines.map((line) => line.productId))).size,
      };
    });
  const series = dailySeries(startDay, orders);
  const previousDay = offsetCalendarDay(startDay, -30);
  const previousStart = Date.parse(orderDayBoundary(previousDay, timeZone));
  const previousRecords = page.items.filter(
    (order) => Date.parse(order.orderCreatedAt) >= previousStart && Date.parse(order.orderCreatedAt) < start,
  );
  const previousOrders = previousRecords.filter((order) => order.cancelledAt === null);
  let previousItems: bigint;
  let previousCountsAreExact = true;
  try {
    previousItems = previousOrders.reduce((total, order) => total + exactItemCount(order.lines), 0n);
  } catch {
    previousItems = -1n;
    previousCountsAreExact = false;
  }
  const previousPeriod = !previousCountsAreExact
    ? undefined
    : {
        customizedOrders: previousOrders.length,
        customizedItems: previousItems,
        series: dailySeries(previousDay, previousOrders),
      };
  return {
    state: 'ready',
    periodDays: 30,
    customizedOrders: orders.length,
    customizedItems: items,
    productsOrdered: new Set(orders.flatMap((order) => order.lines.map((line) => line.productId))).size,
    series,
    ...(previousPeriod ? { previousPeriod } : {}),
  };
}

/** A dedicated store-wide aggregation is distinct from the bounded recent-orders panel. */
export function homeStatisticsFromAggregate(input: unknown): HomeStatistics | undefined {
  const parsed = PurchaseStatisticsSchema.safeParse(input);
  if (!parsed.success || !parsed.data.available) return undefined;
  const result = parsed.data;
  const today = orderCalendarDay(new Date(result.observedAt), result.timeZone);
  const first = offsetCalendarDay(today, -29),
    previousFirst = offsetCalendarDay(first, -30);
  const count = (value: string) => {
    const integer = BigInt(value);
    if (integer > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Count exceeds UI integer range');
    return Number(integer);
  };
  try {
    const period = (start: string) => {
      const days = Array.from({ length: 30 }, (_, index) => offsetCalendarDay(start, index));
      const source = days.map((day) => result.series.find((row) => row.day === day));
      const series = days.map((date, index) => ({
        date,
        customizedOrders: count(source[index]?.orders ?? '0'),
        customizedItems: BigInt(source[index]?.items ?? '0'),
        productsOrdered: new Set(source[index]?.productIds ?? []).size,
      }));
      return {
        customizedOrders: count(series.reduce((sum, row) => sum + BigInt(row.customizedOrders), 0n).toString()),
        customizedItems: series.reduce((sum, row) => sum + row.customizedItems, 0n),
        productsOrdered: new Set(source.flatMap((row) => row?.productIds ?? [])).size,
        series,
      };
    };
    return { state: 'ready', periodDays: 30, ...period(first), previousPeriod: period(previousFirst) };
  } catch {
    return undefined;
  }
}
