import { REQUIRED_SCOPES } from '@insignia/shopify';

export const STORE_INSTALLATION_ID = 'gid://shopify/AppInstallation/9';
/** What Shopify answers for a store that runs a release: the app, its scopes and both Functions, enabled and blocking. */
export function storeBody(store: { shopifyShopId: string; appId: string; appKey: string; apiVersion: string }) {
  const complete = { hasNextPage: false };
  const owned = (kind: 'transform' | 'validation') => ({
    id: `function-${kind}`,
    handle: `insignia-experimental-v2-${kind}`,
    appKey: store.appKey,
  });
  return {
    data: {
      shop: { id: store.shopifyShopId },
      currentAppInstallation: {
        id: STORE_INSTALLATION_ID,
        app: { id: `gid://shopify/App/${store.appId}`, apiKey: store.appKey },
        accessScopes: REQUIRED_SCOPES.map((handle) => ({ handle })),
      },
      shopifyFunctions: {
        nodes: (['transform', 'validation'] as const).map((kind) => ({
          ...owned(kind),
          apiVersion: store.apiVersion,
          apiType: kind === 'transform' ? 'cart_transform' : 'cart_checkout_validation',
          inputQuery: null as string | null,
        })),
        pageInfo: { ...complete },
      },
      cartTransforms: {
        nodes: [
          {
            id: 'gid://shopify/CartTransform/11',
            functionId: 'function-transform',
            blockOnFailure: true,
            createdAt: '2026-11-01T00:00:00Z',
          },
        ],
        pageInfo: { ...complete },
      },
      validations: {
        nodes: [
          {
            id: 'gid://shopify/Validation/12',
            enabled: true,
            blockOnFailure: true,
            createdAt: '2026-11-01T00:00:00Z',
            shopifyFunction: owned('validation'),
          },
        ],
        pageInfo: { ...complete },
      },
    },
  };
}
export type StoreBody = ReturnType<typeof storeBody>['data'];
const first = <T>(items: T[]): T => {
  const [item] = items;
  if (!item) throw new Error('Store fixture incomplete');
  return item;
};
/** Every way a store can differ from the running release. Signing, publishing and purchase admission refuse each one. */
export const STORE_MISMATCHES: readonly (readonly [string, (store: StoreBody) => void, reason: string])[] = [
  ['a Function of another build', (s) => (first(s.shopifyFunctions.nodes).apiVersion = '2026-07'), 'functions'],
  ['a Function with another input query', (s) => (first(s.shopifyFunctions.nodes).inputQuery = 'query{}'), 'functions'],
  ["another app's Function", (s) => (first(s.shopifyFunctions.nodes).appKey = 'other-app'), 'functions'],
  ['a missing Function', (s) => s.shopifyFunctions.nodes.shift(), 'functions'],
  ['a cart transform that is not installed', (s) => s.cartTransforms.nodes.pop(), 'functions'],
  ['a validation that is not installed', (s) => s.validations.nodes.pop(), 'functions'],
  ['a disabled validation', (s) => (first(s.validations.nodes).enabled = false), 'functions'],
  [
    'a cart transform that does not block',
    (s) => (first(s.cartTransforms.nodes).blockOnFailure = false),
    'functions_not_blocking',
  ],
  [
    'a validation that does not block',
    (s) => (first(s.validations.nodes).blockOnFailure = false),
    'functions_not_blocking',
  ],
  ['an incomplete Function list', (s) => (s.shopifyFunctions.pageInfo.hasNextPage = true), 'functions'],
  ['a missing scope', (s) => s.currentAppInstallation.accessScopes.shift(), 'scopes'],
  ['another installation', (s) => (s.currentAppInstallation.id = 'gid://shopify/AppInstallation/8'), 'installation'],
  ['another app', (s) => (s.currentAppInstallation.app.apiKey = 'other-app'), 'installation'],
  ['another shop', (s) => (s.shop.id = 'gid://shopify/Shop/202'), 'installation'],
];
