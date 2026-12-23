import { useEffect, useRef, useState } from 'preact/hooks';
import { withEmbeddedContext } from './embedded-context.ts';
import { productNumber } from './product-number.ts';
import { productConfigHref } from './products-return-path.ts';

type ProductPicker = (options: {
  type: 'product';
  action: 'select';
  multiple: false;
  filter: { variants: false; hidden: true; archived: false; query: string };
}) => Promise<{ id: string }[] | undefined>;
type Bridge = { shopify?: { resourcePicker?: ProductPicker } };

/** "Configure product": Shopify's own product picker, then the chosen product's editor. */
export function useProductPicker() {
  const [picker, setPicker] = useState<'unavailable' | 'idle' | 'picking' | 'failed'>('unavailable');
  const active = useRef(false);
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    if (typeof (window as unknown as Bridge).shopify?.resourcePicker === 'function') setPicker('idle');
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // A page restored by Back still holds the pick that left it.
      active.current = false;
      setPicker((value) => (value === 'picking' ? 'idle' : value));
    };
    window.addEventListener('pageshow', show);
    return () => window.removeEventListener('pageshow', show);
  }, []);
  useEffect(() => {
    if (picker === 'picking') return;
    // The busy button dropped the focus; a merchant using the keyboard goes on from it.
    const button = pressed.current;
    pressed.current = null;
    if (!(button instanceof HTMLElement) || button === document.body) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) button.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [picker]);
  async function configureProduct() {
    const bridge = (window as unknown as Bridge).shopify;
    if (!bridge?.resourcePicker || active.current) return;
    active.current = true;
    pressed.current = document.activeElement;
    setPicker('picking');
    try {
      // No `draft` filter: draft products are listed, with Shopify's Draft badge. Gift cards can't be customized.
      const selected = await bridge.resourcePicker({
        type: 'product',
        action: 'select',
        multiple: false,
        filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
      });
      if (selected) {
        const id = productNumber(selected[0]?.id ?? '');
        if (!id) throw new Error('Invalid product selection');
        location.assign(withEmbeddedContext(productConfigHref(id), location.href));
        return; // Stays busy until the page has left.
      }
      setPicker('idle');
    } catch {
      setPicker('failed');
    }
    active.current = false;
  }
  return { picker, configureProduct };
}
