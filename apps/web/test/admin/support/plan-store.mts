import type { BillingView, IncludedProductsPage } from '@insignia/contracts';
import type { Page } from 'playwright';

/** A synthetic store whose plan includes a limited number of customizable products (#1332), answering what Home, Products
 * and the window read. */
export type PlanStore = {
  published: number;
  places: number;
  /** `coming`: a smaller plan starts later. `current`: it is in force. `none`: the store has no plan. */
  plan: 'coming' | 'current' | 'none';
  startsAt?: string;
  timeZone?: string;
  /** Not the store owner. */
  staff?: boolean;
  chosen?: string[];
  /** A chosen product was deleted in Shopify. */
  deleted?: boolean;
  /** The editor's own product (number 111). `published`: it is one of the store's published products, without orders. */
  editor?: 'published' | 'draft';
};

const named: [title: string, orders: number][] = [
  ['Club hoodie', 148],
  ['Enamel mug', 115],
  ['Canvas tote bag', 90],
  ['Classic cap', 70],
  ['Organic T-shirt', 64],
  ['Kids hoodie', 52],
  ['Steel water bottle', 41],
  ['Piqué polo', 33],
  ['Bucket hat', 27],
  ['Zip hoodie', 21],
];
/** Product number 1001 sells best; every eighth unnamed one is a cap, to search for. */
function catalog(count: number) {
  const caps = ['Kids cap, navy', 'Team cap, black', 'Team cap, red', 'Trucker cap'];
  let cap = 0;
  return Array.from({ length: count }, (_, index) => {
    const [title, orders] = named[index] ?? [
      index % 8 === 2 ? `${caps[cap % 4]}${cap++ > 3 ? ` ${cap}` : ''}` : `Team shirt ${index + 1}`,
      Math.max(0, 20 - index),
    ];
    return { id: String(1001 + index), title, orders };
  });
}
const imageUrl = (title: string) =>
  `https://cdn.shopify.com/plan-store/${title.toLowerCase().match(/hoodie|mug|tote|cap|hat|bottle|polo/)?.[0] ?? 'shirt'}.svg`;

/** Answers the page's reads. `saves` holds every choice the window sent. */
export async function planStore(page: Page, store: PlanStore) {
  const products = catalog(store.published);
  const editorProduct = { id: '111', title: 'Synthetic selected hoodie', orders: 0 };
  if (store.editor === 'published') products.push(editorProduct);
  const saves: { places: number; productIds: string[]; version: string }[] = [];
  const reads: URLSearchParams[] = [];
  const state = {
    store,
    products,
    billingReads: 0,
    saves,
    reads,
    chosen: store.chosen ?? null,
    /** The answer to the next save, instead of saving it. */
    refuse: null as { status: number; json: unknown } | null,
  };
  const forSale = () => state.chosen ?? products.slice(0, store.places).map(({ id }) => id);
  const version = () => (state.chosen ? `saved-${state.chosen.join()}` : 'none');
  function billing(): BillingView {
    const limited = {
      places: store.places,
      productIds: forSale(),
      outside: Math.max(0, products.length - forSale().length),
      chosen: state.chosen !== null,
      deleted: store.deleted ?? false,
    };
    return {
      status: store.plan === 'none' ? 'inactive' : 'active',
      observedAt: '2027-01-02T10:00:00.000Z',
      trialEndsAt: null,
      currentCycle: null,
      scheduledCancellation: false,
      pendingChange: store.plan === 'coming',
      newActionsAllowed: store.plan !== 'none',
      productionTools: true,
      logoLater: true,
      includedProducts: {
        published: products.length,
        canChoose: !store.staff,
        timeZone: store.timeZone ?? 'Europe/Amsterdam',
        current: store.plan === 'current' ? limited : null,
        next: store.plan === 'coming' ? { ...limited, startsAt: store.startsAt ?? '2027-01-14T09:00:00.000Z' } : null,
      },
      standardPrice: null,
      recurringPrice: null,
      developmentTerms: false,
      managementUrl: null,
    };
  }
  await page.route('**/api/admin/billing', (route) => {
    state.billingReads++;
    return route.fulfill({ json: billing() });
  });
  await page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: {
        products: products.slice(0, 20).map(({ id, title }) => ({
          id: `gid://shopify/Product/${id}`,
          title,
          status: 'ACTIVE',
          imageUrl: imageUrl(title),
          variants: [],
          configurationSummary: { state: 'published', methods: ['Embroidery'], locations: ['Left chest'] },
        })),
        nextCursor: null,
      },
    }),
  );
  await page.route('**/api/admin/included-products*', (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const choice = request.postDataJSON();
      saves.push(choice);
      if (state.refuse) {
        const refusal = state.refuse;
        state.refuse = null;
        return route.fulfill(refusal);
      }
      if (choice.version !== version()) return route.fulfill({ status: 409, json: { error: 'Changed' } });
      state.chosen = choice.productIds;
      return route.fulfill({ json: { saved: true } });
    }
    const params = new URL(request.url()).searchParams;
    reads.push(params);
    const ids = params.get('ids')?.split(',');
    const text = params.get('q')?.toLowerCase() ?? '';
    const cursor = params.get('cursor');
    // The product that is being published isn't in the list yet.
    const publishing = params.get('publishing');
    const all =
      publishing && !products.some(({ id }) => id === publishing) ? [editorProduct, ...products] : [...products];
    const matching = all.filter(({ id, title }) => (ids ? ids.includes(id) : title.toLowerCase().includes(text)));
    const start = cursor ? matching.findIndex(({ id }) => id === cursor) + 1 : 0;
    const rows = matching.slice(start, start + 50);
    const answer: IncludedProductsPage = {
      products: rows.map((row) => ({ ...row, imageUrl: imageUrl(row.title) })),
      nextCursor: start + 50 < matching.length ? (rows.at(-1)?.id ?? null) : null,
      ...(!ids &&
        !text &&
        !cursor && {
          choice: {
            total: all.length,
            selected: all.map(({ id }) => id).filter((id) => id === publishing || forSale().includes(id)),
            version: version(),
          },
        }),
    };
    return route.fulfill({ json: answer });
  });
  return state;
}
