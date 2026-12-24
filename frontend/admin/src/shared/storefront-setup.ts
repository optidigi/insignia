import { z } from 'zod';

/** Status of the one storefront app embed, which owns both automatic Customize button placement and cart review. */
export type ThemeSetupStatus = 'active' | 'available' | 'unavailable' | 'unknown';
/** The single definition of "the theme is connected" for Home's setup card and getting-started steps. */
export const themeConnected = (status: ThemeSetupStatus) => status === 'active';

const extensionList = z.array(z.object({ type: z.string(), activations: z.array(z.unknown()) }));
const themeBlock = z.object({
  handle: z.string(),
  target: z.enum(['section', 'head', 'body', 'compliance_head']),
  status: z.enum(['active', 'available', 'unavailable']),
  activations: z.array(
    z.object({
      target: z.string().min(1),
      themeId: z.string().regex(/^gid:\/\/shopify\/OnlineStoreTheme\/\d+$/),
    }),
  ),
});

/** App Bridge reports published-theme placements, never draft-theme or journey completion.
 * The body embed owns both automatic placement and cart repair. A manual section block is an optional placement
 * override, not a setup prerequisite. */
export const themeSetupStatus = (input: unknown) => blockStatus(input, 'cart-repair', 'body');

/** Whether customers have no Customize button in the published theme: the embed is off and so is the manual block
 * (blocks/customize.liquid). An unclear answer about either is never "off". */
export const insigniaOff = (input: unknown) =>
  themeSetupStatus(input) === 'available' && blockStatus(input, 'customize', 'section') === 'available';

function blockStatus(input: unknown, handle: string, target: 'body' | 'section'): ThemeSetupStatus {
  const result = extensionList.safeParse(input);
  if (!result.success) return 'unknown';
  const records = result.data
    .filter((extension) => extension.type === 'theme_app_extension')
    .flatMap((extension) => extension.activations);
  const matches = records.filter(
    (record) => record !== null && typeof record === 'object' && 'handle' in record && record.handle === handle,
  );
  // Ambiguous, missing or invalid records must never produce a positive status or an Enable link.
  if (matches.length !== 1) return 'unknown';
  const parsed = themeBlock.safeParse(matches[0]);
  if (!parsed.success || parsed.data.target !== target) return 'unknown';
  const block = parsed.data;
  if (
    (block.status === 'active' && block.activations.length === 0) ||
    (block.status === 'available' && block.activations.length > 0)
  )
    return 'unknown';
  return block.status;
}

export function storefrontLinks(shop: unknown, apiKey: unknown) {
  if (
    typeof shop !== 'string' ||
    !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop) ||
    typeof apiKey !== 'string' ||
    !/^[a-f0-9]{32}$/.test(apiKey)
  )
    return null;
  const editor = `https://${shop}/admin/themes/current/editor`;
  return {
    // Shopify's app block deep link: proposes the optional customization block (blocks/customize.liquid) in the
    // product page's main section; the merchant positions and saves it in the theme editor.
    productBlock: `${editor}?${new URLSearchParams({ template: 'product', addAppBlockId: `${apiKey}/customize`, target: 'mainSection' })}`,
    // The embed links leave out `template`, so the editor previews the home page (Shopify's documented default).
    // `template=product` let Shopify preview an arbitrary product; on fresh stores that was the gift card, whose
    // preview fails to load and leaves Save disabled, so the activation was never saved.
    // https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration#app-embed-block-deep-linking
    embeds: `${editor}?context=apps`,
    // The one "Insignia storefront" app embed (handle cart-repair) owns the Customize button and cart review.
    activate: `${editor}?${new URLSearchParams({ context: 'apps', activateAppId: `${apiKey}/cart-repair` })}`,
  };
}
