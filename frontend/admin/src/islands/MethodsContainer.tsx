import { MethodCatalogViewSchema, type MethodConfiguration } from '@insignia/contracts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { z } from 'zod';
import ProductAccessNotice from '../components/ProductAccessNotice.js';
import { type MethodProduct, methodProductSchema } from '../methods/method-configuration.mts';
import { useAdminLocale, withAdminLocale } from '../shared/admin-i18n.js';
import { useAdminPageReady } from '../shared/admin-page-ready.js';
import { authenticatedJson, isShopifyBusy, lacksProductAccess } from '../shared/admin-request.js';
import { sessionStore } from '../shared/browser-storage';
import { createMethodCatalogTransport, methodConfigurationForPicker } from './method-catalog-transport';
import SelectedMethods from './SelectedMethods';

const productSchema = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/),
  title: z.string(),
  imageUrl: z.string().nullable(),
  methodSetup: methodProductSchema.shape.setup,
});
const productPage = z.object({ products: z.array(productSchema), nextCursor: z.string().nullable() });
const livePricesSchema = z.object({ changed: z.number(), own: z.number() });
type Ready = {
  kind: 'ready';
  canEdit: boolean;
  methods: MethodConfiguration[];
  products: MethodProduct[];
  currency: string;
  methodCurrencies: Record<string, string>;
  persist(next: MethodConfiguration[]): Promise<MethodConfiguration[]>;
  hasUnfinished(): boolean;
};

const accessLost = (error: unknown) =>
  !!error && typeof error === 'object' && 'status' in error && [401, 403].includes(Number(error.status));

function MethodsContainer() {
  const { t } = useAdminLocale();
  const [state, setState] = useState<Ready | { kind: 'loading' } | { kind: 'failed'; reason?: 'busy' | 'forbidden' }>({
    kind: 'loading',
  });
  const requestVersion = useRef(0);
  const activeRead = useRef<AbortController | null>(null);
  useAdminPageReady(state.kind !== 'loading');
  useEffect(() => {
    void load();
    return () => {
      requestVersion.current++;
      activeRead.current?.abort();
    };
  }, []);
  async function load() {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    const version = ++requestVersion.current;
    const current = () => version === requestVersion.current && !controller.signal.aborted;
    async function read(path: string) {
      controller.signal.throwIfAborted();
      const value = await authenticatedJson(path, { signal: controller.signal });
      controller.signal.throwIfAborted();
      if (!current()) throw new DOMException('Method route retired', 'AbortError');
      return value;
    }
    setState({ kind: 'loading' });
    try {
      let catalog = MethodCatalogViewSchema.parse(await read('/api/admin/methods?view=catalog'));
      if (!catalog.shop || !catalog.authority || !catalog.currency || typeof catalog.canEdit !== 'boolean')
        throw new Error('Method authorization context unavailable');
      let transport = createMethodCatalogTransport({
        records: catalog.methods,
        shop: catalog.shop,
        authority: catalog.authority,
        currency: catalog.currency,
        storage: sessionStore(),
      });
      if (catalog.canEdit)
        // An earlier save that still can't be finished waits for the next one; the page loads without it.
        await transport.resume().catch((error: unknown) => {
          if (accessLost(error)) throw error;
        });
      // A sent write keeps its journal; leaving the route cancels only reads.
      if (!current()) return;
      catalog = MethodCatalogViewSchema.parse(await read('/api/admin/methods?view=catalog'));
      if (!catalog.shop || !catalog.authority || !catalog.currency || typeof catalog.canEdit !== 'boolean')
        throw new Error('Method authorization context unavailable');
      transport = createMethodCatalogTransport({
        records: catalog.methods,
        shop: catalog.shop,
        authority: catalog.authority,
        currency: catalog.currency,
        storage: sessionStore(),
      });
      if (catalog.methods.some((method) => method.configuration.pricing === 'fixed' && method.currency === undefined))
        throw new Error('Saved Method price currency unavailable');
      const methodCurrencies = Object.fromEntries(
        catalog.methods.flatMap((method) => (method.currency ? [[method.configuration.id, method.currency]] : [])),
      );
      // Only products with a setup use a method; every product can add any library method.
      const products: MethodProduct[] = [];
      const cursors = new Set<string>();
      const productIds = new Set<string>();
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ configuration: 'configured' });
        if (cursor) query.set('cursor', cursor);
        const page = productPage.parse(await read(`/api/admin/products?${query}`));
        for (const item of page.products) {
          if (productIds.has(item.id)) throw new Error('Product catalog changed during pagination');
          productIds.add(item.id);
          products.push({
            id: item.id,
            title: item.title,
            configurationProductId: item.id.replace('gid://shopify/Product/', ''),
            image: item.imageUrl ?? '',
            setup: item.methodSetup,
          });
        }
        cursor = page.nextCursor;
        if (cursor && (cursors.has(cursor) || products.length >= 10000))
          throw new Error('Complete product catalog unavailable');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      if (!current()) return;
      products.sort((a, b) => a.title.localeCompare(b.title));
      const canEdit = catalog.canEdit;
      setState({
        kind: 'ready',
        canEdit,
        methods: catalog.methods.map((item) => methodConfigurationForPicker(item.configuration)),
        products,
        currency: catalog.currency,
        methodCurrencies,
        persist: async (next) => {
          try {
            if (!canEdit || version !== requestVersion.current)
              throw Object.assign(new Error('Current edit permission required'), { status: 403 });
            await transport.persist(next);
            const stored = transport.currentRecords().map((item) => methodConfigurationForPicker(item.configuration));
            if (version !== requestVersion.current) return stored;
            const methodCurrencies = Object.fromEntries(
              transport
                .currentRecords()
                .flatMap((method) => (method.currency ? [[method.configuration.id, method.currency]] : [])),
            );
            setState((state) => (state.kind === 'ready' ? { ...state, methodCurrencies } : state));
            return stored;
          } catch (error) {
            if (current() && accessLost(error)) {
              requestVersion.current++;
              setState({ kind: 'failed' });
            }
            throw error;
          }
        },
        hasUnfinished: () => transport.hasUnfinished(),
      });
    } catch (error) {
      if (current())
        setState({
          kind: 'failed',
          reason: isShopifyBusy(error) ? 'busy' : lacksProductAccess(error) ? 'forbidden' : undefined,
        });
    }
  }
  if (state.kind === 'ready')
    return (
      <SelectedMethods
        production
        readOnly={!state.canEdit}
        initial={state.methods}
        products={state.products}
        persist={state.persist}
        livePrices={async (id) =>
          livePricesSchema.parse(await authenticatedJson(`/api/admin/methods/${id}?view=live-prices`))
        }
        hasUnfinished={state.hasUnfinished}
        translationsEnabled
        currency={state.currency}
        methodCurrencies={state.methodCurrencies}
      />
    );
  if (state.kind === 'loading') return null;
  return (
    <s-page heading={t('methods:workflow.title')}>
      <s-section>
        {state.reason === 'forbidden' ? (
          <ProductAccessNotice />
        ) : (
          <s-stack gap="base">
            <s-banner tone="critical">
              {t(state.reason === 'busy' ? 'admin-shell:errors.shopifyBusy' : 'methods:workflow.empty.loadFailure')}
            </s-banner>
            <s-button onClick={() => void load()}>{t('common:actions.retry')}</s-button>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}
export default withAdminLocale(MethodsContainer);
