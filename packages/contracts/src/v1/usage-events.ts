import { z } from 'zod';
import { BROWSER_ERROR_TYPES } from './browser-error.js';
import { CONFIG_REJECTION_CODES } from './config-rejection.js';
import { event } from './event-schema.js';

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

const DESIGNER_DEVICES = ['phone', 'computer'] as const;
const DESIGNER_LANGUAGES = ['en', 'nl', 'de', 'fr', 'es', 'it'] as const;
const DESIGNER_TIMES = ['under_2s', '2_to_5s', 'over_5s'] as const;
/** `language`: none for one that isn't ours. `took`: from the press until the Designer shows. */
const DesignerOpenedSchema = z.strictObject({
  code: z.literal('opened'),
  device: z.enum(DESIGNER_DEVICES),
  language: z.enum(DESIGNER_LANGUAGES).optional(),
  took: z.enum(DESIGNER_TIMES).optional(),
  from: z.enum(['saved_design', 'cart']).optional(),
});
/** `low_resolution`: the note showed in this opening. `started_new`: instead of going on with a saved design. */
const DesignerEndedSchema = z.strictObject({
  code: z.enum(['left_artwork', 'left_quantities', 'left_review', 'added_to_cart']),
  device: z.enum(DESIGNER_DEVICES),
  used: z.array(z.enum(['several_placements', 'artwork_later', 'low_resolution', 'started_new'])).max(4),
});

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
/** With a `device` only to a server that asks for it (`X-Insignia-Usage: 2`). */
export const DesignerReportSchema = z.union([
  DesignerCodeSchema,
  DesignerOpenedSchema,
  DesignerEndedSchema,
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
export type DesignerPageReport = z.infer<typeof DesignerReportSchema>;

/** Totals that only reports with a device add to. Also their names in `designer_day_counted`. */
const DESIGNER_DETAILS = [
  ...DESIGNER_DEVICES.flatMap((device) => DESIGNER_TIMES.map((took) => `${device}_opened_${took}` as const)),
  ...DESIGNER_LANGUAGES.map((language) => `language_${language}` as const),
  'opened_saved_design',
  'opened_from_cart',
  'low_resolution_seen',
  'low_resolution_added',
  'started_new',
  'added_several_placements',
  'added_artwork_later',
] as const;
export type DesignerCount =
  | DesignerReport
  | `${(typeof DESIGNER_DEVICES)[number]}_${'opened' | z.infer<typeof DesignerEndedSchema>['code']}`
  | (typeof DESIGNER_DETAILS)[number];

/** What one report adds one to. Each name once. */
export function designerCounts(report: DesignerPageReport): DesignerCount[] {
  if ('error' in report) return ['error_crashed'];
  if (!('device' in report)) return [report.code];
  const { device } = report;
  if (report.code === 'opened') {
    const { took, language, from } = report;
    return [
      'opened',
      `${device}_opened`,
      ...(took ? [`${device}_opened_${took}` as const] : []),
      ...(language ? [`language_${language}` as const] : []),
      ...(from ? [from === 'cart' ? ('opened_from_cart' as const) : ('opened_saved_design' as const)] : []),
    ];
  }
  const { code, used } = report;
  const added = code === 'added_to_cart';
  const lowResolution = used.includes('low_resolution');
  const counts: [boolean, DesignerCount][] = [
    [lowResolution, 'low_resolution_seen'],
    [lowResolution && added, 'low_resolution_added'],
    [used.includes('started_new'), 'started_new'],
    [added && used.includes('several_placements'), 'added_several_placements'],
    [added && used.includes('artwork_later'), 'added_artwork_later'],
  ];
  return [code, `${device}_${code}`, ...counts.flatMap(([counted, name]) => (counted ? [name] : []))];
}

const count = z.number().int().min(0).max(100_000);
const total = z.number().int().min(0);
/** The same property for each of these names. */
const each = <Name extends string, Value>(names: readonly Name[], value: (name: Name) => Value) =>
  Object.fromEntries(names.map((name) => [name, value(name)])) as Record<Name, Value>;
const DESIGNER_STEPS = ['opened', 'reached_quantities', 'reached_review', 'added_to_cart', 'left'] as const;
const DESIGNER_DEVICE_STEPS = DESIGNER_DEVICES.flatMap((device) =>
  DESIGNER_STEPS.map((step) => `${device}_${step}` as const),
);

/** What only an admin page knows. */
const browserEvents = [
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
  event('artwork_file_downloaded', { file: z.enum(['current', 'other']) }),
  /** Which search and filters do merchants need? Each at most once per visit. */
  event('list_filtered', {
    screen: z.enum(['orders', 'products']),
    by: z.enum(['search', 'artwork', 'date', 'setup']),
  }),
  /** Is the list of products used outside Insignia, and for how many at once? */
  event('product_list_downloaded', { products: count }),
] as const;
/** A browser may report these and nothing else (`POST /api/admin/events`). */
export const BrowserUsageEventSchema = z.discriminatedUnion('name', [
  ...browserEvents,
  /** The page already knew that the plan is full and kept Publish off, so the server had nothing to refuse. */
  event('publish_refused', { code: z.literal('FREE_PRODUCT_TAKEN') }),
]);
export type BrowserUsageEvent = z.infer<typeof BrowserUsageEventSchema>;

/**
 * Everything that may be sent to PostHog (docs/architecture/usage-statistics.md). Properties are fixed codes, counts
 * and yes/no: never text a person typed, nor anything that identifies a store, a person, a product or an order.
 */
export const UsageEventSchema = z.discriminatedUnion('name', [
  ...browserEvents,
  /** How many stores start, leave and come back? */
  event('store_installed', {}),
  event('store_reinstalled', {}),
  event('store_uninstalled', {}),
  /** Do stores put the steps on Home away? The steps themselves are `product_published`, `theme_status_seen` (`active`),
   * `order_recorded` and `order_card_opened`. */
  event('onboarding_dismissed', {}),
  /** How far does a store get between a first setup and a live product? A product that is set up again after its setup
   * was removed doesn't count. */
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
  /** What stops a store from publishing, and how often is that its plan? Not that a setup isn't finished: that has no
   * Publish button. */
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
   * Older Designers don't say `phone_` or `computer_`, nor the details. So divide those by `phone_` and `computer_`
   * together, never by `opened` or `added_to_cart`. Only a page's first opening has a time.
   */
  event('designer_day_counted', {
    ...each(DESIGNER_STEPS, () => total),
    ...each(DESIGNER_DEVICE_STEPS, () => total),
    ...each(DESIGNER_DETAILS, () => total),
    ...each(DESIGNER_FAILURES, () => total),
  }),
]);
export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type UsageEventName = UsageEvent['name'];
export type UsageProperties<Name extends UsageEventName> = Extract<UsageEvent, { name: Name }>['properties'];

/** The properties of `designer_day_counted`, from its `designerCounts`. Ignores names it doesn't know. */
export function designerDay(counts: Readonly<Record<string, number>>): UsageProperties<'designer_day_counted'> {
  const of = (name: DesignerCount) => counts[name] ?? 0;
  const steps = (device: '' | `${(typeof DESIGNER_DEVICES)[number]}_`) => {
    const [artwork, quantities, review, added_to_cart] = [
      of(`${device}left_artwork`),
      of(`${device}left_quantities`),
      of(`${device}left_review`),
      of(`${device}added_to_cart`),
    ];
    return {
      opened: of(`${device}opened`),
      reached_quantities: quantities + review + added_to_cart,
      reached_review: review + added_to_cart,
      added_to_cart,
      left: artwork + quantities + review,
    };
  };
  const perDevice = DESIGNER_DEVICES.flatMap((device) =>
    Object.entries(steps(`${device}_`)).map(([step, times]) => [`${device}_${step}`, times]),
  );
  return {
    ...steps(''),
    ...(Object.fromEntries(perDevice) as Record<(typeof DESIGNER_DEVICE_STEPS)[number], number>),
    ...each(DESIGNER_DETAILS, of),
    ...each(DESIGNER_FAILURES, of),
  };
}
