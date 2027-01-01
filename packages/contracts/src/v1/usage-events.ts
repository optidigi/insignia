import { z } from 'zod';
import { BROWSER_ERROR_TYPES } from './browser-error.js';
import { CONFIG_REJECTION_CODES } from './config-rejection.js';
import { event } from './event-schema.js';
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

/** Why a link to the plans is shown: the `data-plan-reason` of that link. */
const PLAN_REASONS = ['artwork_later', 'production_tools', 'product_limit', 'no_plan', 'plan_notice'] as const;

/** Files the Designer refused, and errors it showed. Also the names of their totals in `designer_day_counted`. */
const DESIGNER_FAILURES = [
  'refused_file_too_large',
  'refused_unsupported_file_type',
  'refused_dimensions_too_large',
  'refused_too_large_to_process',
  'refused_inspection_rejected',
  // Uploading a file.
  'error_read_failed',
  'error_upload_failed',
  'error_processing_failed',
  'error_processing_timeout',
  // Opening the Designer.
  'error_open_failed',
  'error_not_found',
  'error_other_session',
  'error_item_gone',
  // Preparing the price or adding to the cart. Some also occur in the two groups above.
  'error_unknown',
  'error_unavailable',
  'error_review_required',
  'error_artwork_expired',
  'error_position_invalid',
  'error_product_unavailable',
  'error_unsupported_market',
  'error_country_required',
  'error_entitlement_denied',
  'error_capacity',
  'error_cart_lines',
  'error_busy',
  'error_rate_limited',
  'error_session_limited',
  'error_session_quota',
  'error_company_buyer',
  'error_cart_busy',
  'error_cart_rejected',
  'error_cart_rejected_stock',
  'error_cart_undone_stock',
  'error_cart_unconfirmed',
  /** A crash of our own code, counted once per page and place. */
  'error_crashed',
] as const;
/** All that a shopper's page may report: one code, without any ID. `left_`: closed there, the furthest step reached. */
const DESIGNER_REPORTS = [
  'opened',
  'left_artwork',
  'left_quantities',
  'left_review',
  'added_to_cart',
  ...DESIGNER_FAILURES,
] as const;
const DesignerCodeSchema = z.strictObject({ code: z.enum(DESIGNER_REPORTS) });
export type DesignerReport = z.infer<typeof DesignerCodeSchema>['code'];

/** A crash that a page reports: a listed name and a place in a file that is called as our builds call theirs. Anyone can
 * forge one, so a short made-up file name can still pass. */
const crash = {
  type: z.enum(BROWSER_ERROR_TYPES),
  line: z.number().int().min(1).max(10_000_000),
  column: z.number().int().min(1).max(10_000_000),
};
/** Of an admin page: `Orders.BX-m_w1a.js`, or `layout.astro_astro_type_script_index_0_lang.BX-m_w1a.js`. */
export const BrowserErrorReportSchema = z.strictObject({
  error: z.strictObject({
    ...crash,
    file: z
      .string()
      .regex(/^[A-Za-z][\w-]{0,39}(?:\.module|\.astro_astro_type_script_index_\d{1,2}_lang)?\.[\w-]{8}\.js$/),
  }),
});
export const DesignerReportSchema = z.union([
  DesignerCodeSchema,
  z.strictObject({
    error: z.strictObject({
      ...crash,
      file: z.string().regex(/^insignia-[a-z0-9-]{1,30}(?:-[\w-]{8})?\.js$/),
      release: z
        .string()
        .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
        .optional(),
    }),
  }),
]);

const count = z.number().int().min(0).max(100_000);
const total = z.number().int().min(0);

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
  /** Which feature or limit makes stores look at the plans? At most once per reason per visit. */
  event('plans_asked', { screen: z.enum(USAGE_SCREENS), reason: z.enum(PLAN_REASONS) }),
  /** Are the production files used, and for how many orders at once? `omitted`: orders or designs left out. */
  event('production_sheet_downloaded', { orders: count, omitted: count }),
  event('artwork_zip_downloaded', { orders: count, files: count, omitted: count }),
  /** Are single files used next to the ZIP? `current`: the button at its place. `other`: as
   * ordered, or from the history. */
  event('artwork_file_downloaded', { version: z.enum(['current', 'other']) }),
  /** Do merchants need the search on Products? At most once per visit. */
  event('products_searched', {}),
  /** Which search and filters do merchants need? Each at most once per visit. */
  event('list_filtered', {
    screen: z.enum(['orders', 'products']),
    by: z.enum(['search', 'artwork', 'date', 'setup']),
  }),
  /** Is the list of products used outside Insignia, and for how many at once? */
  event('product_list_downloaded', { products: count }),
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
  /**
   * How large is a setup when it goes live, and is this the product's first time? Only `first` is known of an older
   * setup. `measured`: every photo with a placement has a real size.
   */
  event('product_published', {
    first: z.boolean(),
    placements: count.optional(),
    methods: count.optional(),
    sizes: count.optional(),
    photos: count.optional(),
    measured: z.boolean().optional(),
    artwork_later: z.boolean().optional(),
  }),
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
  /** Does our email that asks a customer for artwork go out? Next to `missing_artwork_received` it says if it works. */
  event('artwork_email_sent', {}),
  /** How many stores see our card on Shopify's order page? At most once per store and UTC day. */
  event('order_card_opened', {}),
  /** Do customized orders match what was signed? */
  event('order_recorded', {
    result: z.enum(ORDER_USAGE_RESULTS),
    test_order: z.boolean(),
    artwork_to_follow: z.boolean(),
  }),
  /**
   * Where do shoppers stop in the Designer, and what gets in their way? One store's totals of one UTC day. `opened`
   * starts at the artwork step; `left` can be missed when a page ends suddenly.
   * `refused_*` counts files. `error_*` counts the openings that met the error, and each failed attempt to open.
   */
  event('designer_day_counted', {
    opened: total,
    reached_quantities: total,
    reached_review: total,
    added_to_cart: total,
    left: total,
    ...(Object.fromEntries(DESIGNER_FAILURES.map((code) => [code, total])) as Record<
      (typeof DESIGNER_FAILURES)[number],
      typeof total
    >),
  }),
]);
export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type UsageEventName = UsageEvent['name'];
export type UsageProperties<Name extends UsageEventName> = Extract<UsageEvent, { name: Name }>['properties'];

/** The properties of `designer_day_counted`, from how often each code was reported. Ignores codes it doesn't know. */
export function designerDay(counts: Readonly<Record<string, number>>): UsageProperties<'designer_day_counted'> {
  const of = (code: DesignerReport) => counts[code] ?? 0;
  const reachedReview = of('left_review') + of('added_to_cart');
  return {
    opened: of('opened'),
    reached_quantities: of('left_quantities') + reachedReview,
    reached_review: reachedReview,
    added_to_cart: of('added_to_cart'),
    left: of('left_artwork') + of('left_quantities') + of('left_review'),
    ...(Object.fromEntries(DESIGNER_FAILURES.map((code) => [code, of(code)])) as Record<
      (typeof DESIGNER_FAILURES)[number],
      number
    >),
  };
}
