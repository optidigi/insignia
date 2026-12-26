import { z } from 'zod';

export type ThemeSetupStatus = 'active' | 'available' | 'unavailable' | 'unknown';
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

/** App Bridge reports published-theme placements only. The body embed owns automatic placement; a manual section
 * block is an optional override. */
export const themeSetupStatus = (input: unknown) => blockStatus(input, 'cart-repair', 'body');

/** An unclear answer about the embed or the manual block is never "off". */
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
    productBlock: `${editor}?${new URLSearchParams({ template: 'product', addAppBlockId: `${apiKey}/customize`, target: 'mainSection' })}`,
    // No `template`, so the editor previews the home page: `template=product` could preview the gift card, whose
    // preview fails and leaves Save disabled.
    embeds: `${editor}?context=apps`,
    activate: `${editor}?${new URLSearchParams({ context: 'apps', activateAppId: `${apiKey}/cart-repair` })}`,
  };
}
