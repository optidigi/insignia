import { z } from 'zod';
import { CONFIG_REJECTION_CODES } from './config-rejection.js';
import { GUIDANCE_STEPS } from './merchant-preferences.js';

/** `none`: Shopify answered that the store has no active subscription. */
export const USAGE_PLANS = ['none', 'free', 'standard', 'pro'] as const;
export type UsagePlan = (typeof USAGE_PLANS)[number];

/** `MATCHED`: the order agrees with what was signed. `OTHER`: a result without a code of its own. */
export const ORDER_USAGE_RESULTS = [
  'MATCHED',
  'AUTHORIZATION_HISTORY_MISMATCH',
  'AUTHORIZATION_HISTORY_UNAVAILABLE',
  'AUTHORIZATION_REVOKED_AT_PURCHASE',
  'CHECKOUT_ENFORCEMENT_UNVERIFIED',
  'CHECKOUT_ORIGIN_UNVERIFIED',
  'CONTEXT_UNVERIFIED',
  'CUSTOMIZATION_MARKERS_MISSING',
  'DUPLICATE_ORDER_LINE',
  'HISTORICAL_KEY_MISMATCH',
  'HISTORICAL_RETENTION_METADATA_UNAVAILABLE',
  'INCOMPLETE_AUTHORIZATION_SET',
  'INSTALLATION_INACTIVE_AT_PURCHASE',
  'INVALID_AUTHORIZATION_SIGNATURE',
  'INVALID_ORDER_CARRIERS',
  'INVALID_ORDER_TIME',
  'INVALID_PROVIDER_TIME',
  'MIXED_AUTHORIZATION_SETS',
  'ORDER_CONTEXT_MISMATCH',
  'ORDER_EDITED',
  'ORDER_LINE_MISMATCH',
  'ORDER_OWNERSHIP_MISMATCH',
  'ORDER_READ_INCOMPLETE',
  'UNSUPPORTED_ORDER_BOUNDARY',
  'UNSUPPORTED_ORDER_EDIT',
  'OTHER',
] as const;
export type OrderUsageResult = (typeof ORDER_USAGE_RESULTS)[number];
export const orderUsageResult = (exception: string | null): OrderUsageResult =>
  exception === null ? 'MATCHED' : (ORDER_USAGE_RESULTS.find((code) => code === exception) ?? 'OTHER');

/** The admin screens, by the name of their page title. */
export const USAGE_SCREENS = [
  'home',
  'products',
  'configuration',
  'methods',
  'orders',
  'order',
  'settings',
  'billing',
  'permissions',
  'privacy',
  'storefront',
  'translations',
] as const;
export const STORE_PREVIEW_FAILURES = [
  'appearance-unavailable',
  'assigned-images-required',
  'draft-invalid',
  'product-name-required',
  'view-required',
  'product-image-required',
  'images-for-placement-views-required',
  'areas-outside-image',
  'view-name-required',
  'priced-placement-required',
  'placement-limit-exceeded',
  'draft-load-failed',
  'preview-open-failed',
  'theme-off',
  'no-store-page',
  'preview-not-started',
] as const;

const count = z.number().int().min(0).max(100_000);
const event = <Name extends string, Shape extends z.ZodRawShape>(name: Name, properties: Shape) =>
  z.strictObject({ name: z.literal(name), properties: z.strictObject(properties) });

/** What only an admin page knows. A browser may report these and nothing else (`POST /api/admin/events`). */
export const BrowserUsageEventSchema = z.discriminatedUnion('name', [
  /** Which screens do stores use, and which do they never find? */
  event('screen_opened', { screen: z.enum(USAGE_SCREENS) }),
  /** Is turning Insignia on in the theme what holds a new store up? */
  event('theme_status_seen', { status: z.enum(['active', 'available', 'unavailable', 'unknown']) }),
  /** Which editor tools matter? At most once per tool per visit. */
  event('editor_tool_used', {
    tool: z.enum(['drawing-placement', 'movement-edit', 'measuring', 'size-preview', 'group-area-edit']),
  }),
  /** Is copying a setup used, and does it work? Counts products; `skipped` ones can't take the setup. */
  event('setup_copied', { copied: count, skipped: count, failed: count }),
  /** Do merchants look in their store first, and what stops them? `draft`: not the live product page. */
  event('store_preview_opened', { draft: z.boolean() }),
  event('store_preview_failed', { reason: z.enum(STORE_PREVIEW_FAILURES) }),
  /** From where do stores go to Shopify's plan page? `automatic`: Home sent a store without a plan there. */
  event('plan_page_opened', { screen: z.enum(USAGE_SCREENS), automatic: z.boolean() }),
  /** Are the production files used, and for how many orders at once? `omitted`: orders or designs left out. */
  event('production_sheet_downloaded', { orders: count, omitted: count }),
  event('artwork_zip_downloaded', { orders: count, files: count, omitted: count }),
  /** Do merchants need the search on Products? At most once per visit. */
  event('products_searched', {}),
]);
export type BrowserUsageEvent = z.infer<typeof BrowserUsageEventSchema>;

/**
 * Everything that may be sent to PostHog (specification §13.3). Properties are fixed codes, counts and yes/no: never
 * text a person typed, nor anything that identifies a store, a person, a product or an order.
 */
export const UsageEventSchema = z.discriminatedUnion('name', [
  ...BrowserUsageEventSchema.options,
  /** How many stores start, leave and come back? */
  event('store_installed', {}),
  event('store_reinstalled', {}),
  event('store_uninstalled', {}),
  /** Where do new stores stop during setup? */
  event('onboarding_step_completed', { step: z.enum(GUIDANCE_STEPS) }),
  event('onboarding_dismissed', {}),
  /** How far does a store get between a first setup and a live product? */
  event('setup_created', {}),
  event('setup_removed', {}),
  event('method_created', {}),
  event('method_deleted', {}),
  event('preview_photo_uploaded', {}),
  event('product_published', {}),
  event('product_taken_off', {}),
  /** What stops a store from publishing, and how often is that its plan? */
  event('publish_refused', { code: z.enum(CONFIG_REJECTION_CODES) }),
  /** Do stores on a limited plan choose their products themselves? */
  event('included_products_chosen', { products: count, places: count }),
  /** Which stores move up or down? */
  event('plan_changed', { from: z.enum(USAGE_PLANS), to: z.enum(USAGE_PLANS) }),
  /** Are these settings used? */
  event('translations_saved', { languages: count }),
  event('artwork_email_setting_changed', { enabled: z.boolean() }),
  /** Does missing artwork arrive, and who supplies it? */
  event('artwork_link_created', {}),
  event('missing_artwork_received', { source: z.enum(['customer', 'merchant']) }),
  /** Do customized orders match what was signed? */
  event('order_recorded', {
    result: z.enum(ORDER_USAGE_RESULTS),
    test_order: z.boolean(),
    artwork_to_follow: z.boolean(),
  }),
]);
export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type UsageEventName = UsageEvent['name'];
export type UsageProperties<Name extends UsageEventName> = Extract<UsageEvent, { name: Name }>['properties'];
