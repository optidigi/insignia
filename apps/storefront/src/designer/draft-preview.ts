import { readDraftPreview } from '../../../../frontend/designer/src/artwork-preview-config';
import type { DesignerPorts } from '../../../../frontend/designer/src/runtime';
import { rasterPixels } from '../../../web/src/islands/artwork-upload';
// The preview shares code with the controller's chunk. Importing that chunk whole keeps the code in it; otherwise the build
// splits it into more files that every shopper loads.
import './controller';
import { createDesignerFrame } from './frame-host';
import { prepareDesignerLanguage } from './modal';

/** Only Insignia's own admin may show something here: any other site could put its own text on the merchant's store. */
const appOrigins = ['https://app.insigniacustomizer.com', 'https://app-staging.insigniacustomizer.com'];
const waitMs = 10_000;

/**
 * "Preview in store": the editor's tab opened this product page with `#insignia-preview`. Asks that tab for the draft,
 * cuts the link between the tabs, and opens the Designer with the draft. The draft is in this page's memory only.
 */
export function receiveDraftPreview() {
  const opener = window.opener as Window | null;
  const productId = document.querySelector('insignia-cart-repair[page-product-id]')?.getAttribute('page-product-id');
  if (!opener) return;
  if (!productId) {
    // Shopify's password page, for one, keeps the hash too. The merchant enters the password and chooses preview again.
    window.opener = null;
    return;
  }
  history.replaceState(history.state, '', location.pathname + location.search);
  const cut = () => {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    window.opener = null;
  };
  function receive(event: MessageEvent) {
    if (event.source !== opener || !appOrigins.includes(event.origin)) return;
    if (event.data?.type !== 'insignia:draft-preview:data') return;
    try {
      const draft = readDraftPreview(event.data, productId ?? '');
      opener?.postMessage({ type: 'insignia:draft-preview:opened' }, event.origin);
      void show(draft);
    } catch {
      // The editor's tab hears nothing back and says that the preview didn't start.
    } finally {
      cut();
    }
  }
  const timer = setTimeout(cut, waitMs);
  window.addEventListener('message', receive);
  // To any origin: it says nothing, and only an Insignia tab answers it.
  opener.postMessage({ type: 'insignia:draft-preview:ready' }, '*');
}

async function show({ config, notice, dispose }: ReturnType<typeof readDraftPreview>) {
  const locale = document.documentElement.lang || 'en';
  const uploads = new Set<string>();
  /** The artwork the merchant tries stays in this page, and nothing can go in the cart. */
  const ports: DesignerPorts = {
    artwork: {
      async upload(file, { signal }) {
        const url = URL.createObjectURL(file);
        uploads.add(url);
        // Decoding here supports an SVG with only a viewBox as well as raster files.
        const image = new Image();
        image.src = url;
        await image.decode();
        signal.throwIfAborted();
        return {
          id: crypto.randomUUID(),
          name: file.name,
          url,
          width: image.naturalWidth,
          height: image.naturalHeight,
          ...rasterPixels(file.type, image.naturalWidth, image.naturalHeight),
        };
      },
    },
    cart: {
      async commit() {
        throw new Error('A preview cannot change the cart');
      },
    },
  };
  await prepareDesignerLanguage(locale);
  const frame = createDesignerFrame({
    config,
    ports,
    locale,
    previewNotice: notice,
    onClose() {
      frame.destroy();
      dispose();
      for (const url of uploads) URL.revokeObjectURL(url);
    },
  });
}
