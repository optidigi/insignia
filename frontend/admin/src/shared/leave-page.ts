import { withEmbeddedContext } from './embedded-context.ts';

type Bridge = { saveBar?: { hide(id: string): Promise<unknown> } };

/** Shopify asks before leaving while its save bar shows and keeps a modal's backdrop until it is hidden, so retire
 * both before the page unloads. */
export async function leavePage({
  href,
  saveBarId,
  closeDialog,
  disarm,
}: {
  href: string;
  saveBarId: string;
  closeDialog?(): void;
  disarm(): void;
}): Promise<void> {
  closeDialog?.();
  // Let a closing dialog unmount; it hides its Shopify overlay as it does.
  await new Promise((resolve) => setTimeout(resolve));
  try {
    await (window as unknown as { shopify?: Bridge }).shopify?.saveBar?.hide(saveBarId);
  } catch {
    // An unavailable host save bar cannot ask to stay either.
  }
  disarm();
  location.assign(withEmbeddedContext(href, location.href));
}
