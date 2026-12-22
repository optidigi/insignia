/** Explicit loopback-only preview controls and fake consent outcomes. No native authority. */
import { createTranslationsPreviewStoragePort, settingsArea, settingsExamples } from './settings-preview-fixtures.mts';

const area = settingsArea(location.pathname);
const exampleParameter = area === 'translations' ? '__translations_example' : '__settings_example';
const example =
  new URLSearchParams(location.search).get(exampleParameter) ?? (area ? settingsExamples[area][0][0] : 'initial');
const checkoutScopes = ['read_cart_transforms', 'read_validations'];
const productScopes = ['write_products', 'read_publications'];
const allScopes = [
  ...productScopes,
  ...checkoutScopes,
  'read_orders',
  'write_cart_transforms',
  'write_validations',
  'write_app_proxy',
];
const granted = new Set(
  allScopes.filter(
    (scope) =>
      !(example === 'product-missing' && productScopes.includes(scope)) &&
      !(['missing', 'declined', 'uncertain'].includes(example) && checkoutScopes.includes(scope)),
  ),
);
const detail = () => ({
  granted: [...granted],
  optional: [...productScopes, ...checkoutScopes].filter((scope) => !granted.has(scope)),
  required: [],
});
const previewWindow = window as unknown as {
  shopify: {
    config: { locale: string; shop?: string };
    app?: { extensions(): Promise<unknown> };
    idToken(): Promise<string>;
    loading(): void;
    scopes: {
      query(): Promise<ReturnType<typeof detail>>;
      request(scopes: string[]): Promise<{ result: string; detail: ReturnType<typeof detail> }>;
    };
  };
};
previewWindow.shopify = {
  config: {
    locale: new URL(location.href).searchParams.get('locale') ?? 'en-GB',
    ...(['storefront', 'translations'].includes(area ?? '') && example !== 'outside'
      ? { shop: 'insignia-preview.myshopify.com' }
      : {}),
  },
  idToken: async () => 'LOCAL-SYNTHETIC-PREVIEW',
  loading: () => {},
  scopes: {
    query: async () => {
      if (example === 'error') throw new Error('Synthetic access unavailable');
      return detail();
    },
    request: async (scopes) => {
      if (!area) throw new Error('Local preview cannot request Shopify permissions');
      if (example === 'uncertain') throw new Error('Synthetic result unknown');
      if (example === 'declined') return { result: 'declined-all', detail: detail() };
      for (const scope of scopes) granted.add(scope);
      return { result: 'granted-all', detail: detail() };
    },
  },
};

// Local-only storage-port fixtures. The initial scenario deliberately uses the
// real browser storage port so edits survive a reload in the preview.
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

if (area === 'translations' && example !== 'initial' && isLoopbackHost(location.hostname)) {
  const readOnly = example === 'read-only';
  const storagePort = createTranslationsPreviewStoragePort(example);
  (
    window as unknown as {
      __insigniaCustomerTranslationsPreview?: {
        example: string;
        readOnly: boolean;
        storagePort: typeof storagePort;
      };
    }
  ).__insigniaCustomerTranslationsPreview = { example, readOnly, storagePort };
}

if (area === 'storefront') {
  let attempts = 0;
  if (example !== 'unsupported')
    previewWindow.shopify.app = {
      extensions: async () => {
        attempts++;
        if (example === 'error' && attempts === 1) throw new Error('Synthetic theme check unavailable');
        if (example === 'unknown') return [];
        const block = (handle: string, active: boolean) => ({
          handle,
          name: handle,
          target: handle === 'customize' ? 'section' : 'body',
          status:
            example === 'unavailable' && handle === 'cart-repair' ? 'unavailable' : active ? 'active' : 'available',
          activations: active
            ? [
                {
                  target: handle === 'customize' ? 'template--product/main/insignia' : 'theme',
                  themeId: 'gid://shopify/OnlineStoreTheme/123',
                },
              ]
            : [],
        });
        return [
          {
            handle: 'insignia',
            type: 'theme_app_extension',
            activations: [block('customize', example === 'active'), block('cart-repair', example === 'active')],
          },
        ];
      },
    };
  // Only the loopback demonstration intercepts synthetic Shopify links. The shipped UI
  // retains real theme editor deep links; this preview cannot modify a merchant theme.
  document.addEventListener(
    'click',
    (event) => {
      const control = event
        .composedPath()
        .find((node): node is Element => node instanceof Element && node.matches('s-button[href], a[href]'));
      const href = control?.getAttribute('href');
      if (!href) return;
      const url = new URL(href, location.href);
      if (url.hostname !== 'insignia-preview.myshopify.com' || url.pathname !== '/admin/themes/current/editor') return;
      event.preventDefault();
      const handoff = new URL('/__preview/settings/theme-handoff', location.origin);
      handoff.searchParams.set(
        'task',
        url.searchParams.has('addAppBlockId') ? 'button' : url.searchParams.has('activateAppId') ? 'cart' : 'editor',
      );
      handoff.searchParams.set('example', example);
      window.top?.location.assign(handoff.href);
    },
    true,
  );
}

if (area === 'translations') {
  document.addEventListener(
    'click',
    (event) => {
      const control = event
        .composedPath()
        .find(
          (node): node is Element => node instanceof Element && node.matches('s-button[href], s-link[href], a[href]'),
        );
      if (control?.getAttribute('href') !== 'shopify://admin/settings/languages') return;
      event.preventDefault();
      const handoff = new URL('/__preview/settings/language-handoff', location.origin);
      handoff.searchParams.set('example', example);
      window.top?.location.assign(handoff.href);
    },
    true,
  );
}

if (area) {
  const original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      url.origin === location.origin &&
      (['/api/admin/billing', '/api/admin/readiness'].includes(url.pathname) ||
        url.pathname.startsWith('/api/purchases/v1/privacy'))
    ) {
      url.searchParams.set(
        '__settings_example',
        example === 'product-missing' && productScopes.every((scope) => granted.has(scope)) ? 'allowed' : example,
      );
      return original(new Request(url, request));
    }
    return original(request);
  };
}

// The surrounding preview shell owns the scenario picker, never the product UI.
if (window === window.top && area) {
  window.addEventListener('DOMContentLoaded', () => {
    const footer = document.querySelector('footer[data-demo-controls]');
    if (!footer) return;
    const label = document.createElement('label');
    const exampleLabel = area === 'translations' ? 'Translations example' : 'Settings example';
    label.textContent = `${exampleLabel} `;
    const select = document.createElement('select');
    select.setAttribute('aria-label', exampleLabel);
    for (const [value, text] of settingsExamples[area]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.append(option);
    }
    select.value = example;
    select.addEventListener('change', () => {
      const url = new URL(location.href);
      url.searchParams.set(exampleParameter, select.value);
      location.assign(url);
    });
    label.append(select);
    footer.replaceChildren(label);
  });
}
