import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import { cartJournal } from '../buyer.ts';
import { createAjaxCartAdapter } from '../cart.ts';
import { leaveDesigner } from './back-entry.ts';
import { type CartReview, checkoutOutlook } from './checkout-outlook.ts';
import { createDesignerFrame } from './frame-host.ts';
import { type createDesignerModal, type DesignerRefusal, prepareDesignerLanguage } from './modal';
import { removedProducts } from './removed-items.ts';
import type { CheckoutOutlook } from './repair-state.ts';
/**
 * Missing editable facts do not create a dummy catalogue or quote. Only observed cart removal is available.
 * `refusal`: why Insignia does not serve this shopper here, or that the product has no live customization now; the view
 * says it at once.
 */
export async function mountUnavailableDesigner(input: {
  refusal?: DesignerRefusal | 'not-customizable-now';
  cartReview: CartReview;
  /** The element that carries this page's country and Market. */
  page: Element;
  modal?: ReturnType<typeof createDesignerModal>;
  title?: string;
  locale: string;
  wording?: import('@insignia/contracts').MerchantCustomerWordingView;
  cartRoot: string;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  onClose(): void;
  retry(): Promise<void>;
  /** False once the owning element has moved on; a late confirmation then never navigates. */
  isCurrent(): boolean;
}) {
  const cart = createAjaxCartAdapter({ root: input.cartRoot, journal: cartJournal(input.storage, input.cartRoot) });
  await prepareDesignerLanguage(input.locale);
  let canRemoveAll = false;
  let checkout: CheckoutOutlook = 'unknown';
  try {
    const { customized, currency, shown } = await cart.read();
    canRemoveAll = customized.length > 0;
    checkout = checkoutOutlook(
      input.cartReview,
      customized.map(({ key, properties }) => ({ properties, original_price: shown.get(key)?.unitPrice })),
      {
        currency,
        country: input.page.getAttribute('country') ?? undefined,
        marketId: input.page.getAttribute('market-id') ?? undefined,
      },
    );
    // The buyer may have changed country in another tab: an outdated page can't say what checkout does.
    if (input.refusal === 'not-customizable-now' && checkout !== 'unknown') {
      const { pageIsCurrent } = await import('../cart-move');
      if (!(await pageIsCurrent(input.cartRoot, input.page))) checkout = 'unknown';
    }
  } catch {
    /* Unobserved contents cannot offer removal. */
  }
  let reviewed: Awaited<ReturnType<typeof cart.read>> | undefined;
  let destroyed = false;
  const current = () => !destroyed && input.isCurrent();
  function destroy() {
    destroyed = true;
    frame.destroy();
  }
  const frame = createDesignerFrame({
    modal: input.modal,
    onInitializationRetry: async () => {
      destroy();
      await input.retry();
    },
    title: input.title,
    locale: input.locale,
    wording: input.wording,
    repair:
      input.refusal === 'not-customizable-now'
        ? { cause: 'not-customizable-now', canRemoveAll, checkout }
        : {
            cause:
              input.refusal === 'company-buyer'
                ? 'company-buyer'
                : input.refusal
                  ? 'unsupported-context'
                  : 'unavailable',
            canRemoveAll,
          },
    onClose: input.onClose,
    async onRepair(action) {
      if (action === 'retry') {
        await input.retry();
        return;
      }
      if (action === 'remove-all') {
        const actual = await cart.read();
        if (!actual.customized.length) throw new Error('No observed customization to remove');
        reviewed = actual;
        const review: DesignerQuoteReview = {
          currency: actual.currency,
          // Nothing customized remains, so the review shows no amount.
          exponent: 0,
          customizedQuantity: 0,
          groups: [],
          removed: removedProducts(actual),
        };
        return review;
      }
      if (action !== 'confirm' || !reviewed) throw new Error('Observed removal review required');
      const applied = await cart.apply([], { expectedFingerprint: reviewed.fingerprint, repair: true });
      // Explicit removal is how an unknown earlier write is retired; its tombstone stays for late carriers.
      if (applied.status !== 'applied' || !applied.cart) throw new Error('Cart removal remains unresolved');
      reviewed = undefined;
      window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
      // Like every confirmed removal: Shopify's cart page shows the result (D1). Decided before this
      // Designer tears itself down, so its own teardown cannot cancel the navigation.
      const navigate = current();
      destroy();
      // Focus returns to the cart entry, as on any close, in case the navigation is cancelled.
      input.onClose();
      if (navigate) leaveDesigner(`${input.cartRoot}cart`);
      return;
    },
  });
  return {
    open() {
      return frame.open();
    },
    destroy,
  };
}
