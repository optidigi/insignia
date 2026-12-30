import type { BillingView } from './billing-view.js';

/** Home presents current facts; owning product/order pages perform the work. */
interface HomeLink {
  label: string;
  href: string;
}

export interface HomeProduct {
  id: string;
  title: string;
  href: string;
  thumbnail?: string;
  /** A newer draft may coexist with an effective published configuration. */
  published?: boolean;
}

/** `busy`: Shopify was throttling, so nothing was read; the same read can be tried again. */
type HomeReadState = { state: 'loading' } | { state: 'failed'; reason?: 'busy' } | { state: 'restricted' };

export type HomeProductsPanel =
  | HomeReadState
  | {
      state: 'ready';
      catalog: 'no-products' | 'unconfigured' | 'configured' | 'unknown';
      drafts: HomeProduct[];
      canConfigure: boolean;
      /** The account may see products but not change them. */
      viewOnly?: boolean;
      hasPublishedProduct?: boolean;
      createProductHref?: string;
    };

export interface HomeOrder {
  id: string;
  /** Shopify's order name is content and may be absent. */
  orderName?: string;
  /** Stable display fallback input, kept separate from the app-owned reference caption. */
  orderNumber: string;
  href: string;
  productTitles: Array<string | null>;
  orderCreatedAt: string;
  /** Absent when everything was refunded or removed: nothing is made. */
  status?: 'artwork-ready' | 'artwork-needed' | 'waiting' | 'expired' | 'cancelled';
  /** Without refunded or removed units. */
  itemCount: bigint;
  test?: boolean;
  needsReview?: true;
}

/** Only supported merchant interventions belong here, never waiting or historic expiry. */
type HomeOrderTaskReason =
  'artwork-missing' | 'artwork-supplied' | 'replacement-artwork-review' | 'artwork-confirmation';
type HomeOrderTaskAction = 'review-order';
export interface HomeOrderTask {
  id: string;
  orderName?: string;
  orderNumber: string;
  href: string;
  productTitle: string | null;
  reason: HomeOrderTaskReason;
  action: HomeOrderTaskAction;
}

export type HomeOrdersPanel =
  | HomeReadState
  /** Refused for another reason than a missing right. */
  | { state: 'refused' }
  | {
      state: 'ready';
      items: HomeOrder[];
      hasMore: boolean;
      tasks: HomeOrderTask[];
      timeZone: string;
      /** The first order read after an installation has not finished. */
      lookingForOrders?: true;
      /** Only a complete, authoritative attention query can supply this total. */
      tasksTotal?: number;
    };

export interface HomeActivityDay {
  date: string;
  customizedOrders: number;
  customizedItems: bigint;
  productsOrdered: number;
}

/** Complete non-cancelled order facts, test orders included, for the last 30 store-calendar days including today. */
export type HomeStatistics =
  | {
      state: 'ready';
      periodDays: 30;
      customizedOrders: number;
      customizedItems: bigint;
      productsOrdered: number;
      series?: HomeActivityDay[];
      previousPeriod?: {
        customizedOrders: number;
        customizedItems: bigint;
        series?: HomeActivityDay[];
      };
    }
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'restricted' };

export interface HomeGuidance {
  dismissed: boolean;
  initiallyExpanded?: boolean;
  /** Steps shown as done: merchant acknowledgements plus `observedSteps`. */
  completedSteps?: HomeGuidanceStepId[];
  /** Steps done because the store says so (published product, connected theme, a recorded order); the merchant
   * cannot untick them. */
  observedSteps?: HomeGuidanceStepId[];
}

export const homeGuidanceStepIds = ['product', 'storefront', 'test', 'order-card'] as const;
export type HomeGuidanceStepId = (typeof homeGuidanceStepIds)[number];

export interface HomeSetupTask {
  id: string;
  kind: 'storefront' | 'test';
  reason?: 'disabled' | 'check';
  state: 'complete' | 'acknowledged' | 'pending' | 'unknown';
  action?: Pick<HomeLink, 'href'>;
}

export interface HomeSetup {
  tasks: HomeSetupTask[];
  initiallyCollapsed?: boolean;
  /** Optional caller-scoped collapse key, separate from getting-started dismissal. */
  preferenceKey?: string;
}

/** `planSelectionUrl`: Shopify's managed-pricing plan selection, when the store has no plan or its plan will end. */
export type HomeNotice =
  /** The plan leaves out products, or there is none while products are published (#1332). */
  | { kind: 'plan-products'; view: BillingView }
  | { kind: 'plan-restriction'; planSelectionUrl?: string }
  | { kind: 'plan-ending'; endsAt: string | null; timeZone?: string; planSelectionUrl?: string };

export type MerchantHomeModel =
  | { state: 'loading' }
  | { state: 'unavailable'; reason?: 'session-lost' | 'busy' | 'permission'; reopenHref?: string }
  | {
      state: 'ready';
      products: HomeProductsPanel;
      orders: HomeOrdersPanel;
      setup?: HomeSetup;
      notice?: HomeNotice;
      /** Insignia is off in the live theme after the first day: where to turn it on. */
      themeOff?: HomeSetupTask['action'];
      statistics?: HomeStatistics;
      guidance?: HomeGuidance;
      /** A new store's checkout Functions are in their wait (spec §6.2): when a publish can succeed. */
      storePreparingUntil?: string;
    };

export type HomePanel = 'products' | 'orders';
