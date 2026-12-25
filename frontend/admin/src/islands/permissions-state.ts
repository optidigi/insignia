type PermissionStatus =
  | 'allow-product-setup'
  | 'product-setup-needed'
  | 'checkout-setup-needed'
  | 'allow-checkout-checks'
  | 'access-checked'
  | 'checkout-declined'
  | 'product-declined'
  | 'check-failed'
  | 'checkout-result-unknown'
  | 'product-result-unknown';
export type PermissionOperation = 'check' | 'checkout-consent' | 'product-consent';
export type PermissionNeeds = { checkout: string[]; product: string[] };
export type PermissionState = {
  phase: 'idle' | 'checking' | 'requesting' | 'ready' | 'failed';
  attempt: number;
  operation: PermissionOperation;
  missing: string[];
  missingProduct: string[];
  status: PermissionStatus | null;
  access: { canRead: boolean; canEdit: boolean } | null;
  setupAccess: boolean | null;
  orderAccess: boolean | null;
  productAccess: { canWriteProducts: boolean; canReadPublications: boolean } | null;
  /** A permission the product access read depends on was not there, so it was not run. */
  blocked: boolean;
};
export type PermissionEvent =
  | { type: 'operation-started'; attempt: number; operation: PermissionOperation }
  | { type: 'scopes-observed'; attempt: number; needs: PermissionNeeds; granted: string[] }
  | { type: 'access-observed'; attempt: number; access: { canRead: boolean; canEdit: boolean } }
  | { type: 'verification-finished'; attempt: number; needs: PermissionNeeds }
  | { type: 'consent-declined'; attempt: number; requested: PermissionNeeds }
  | { type: 'verification-failed'; attempt: number; refused: boolean };
export function accessReadBlocked(needs: PermissionNeeds): boolean {
  return needs.product.includes('write_products') || needs.checkout.length > 0;
}
/** In Shopify a write scope includes its read scope, and a scope list may name only the write one. */
export function withImpliedReadScopes(scopes: string[]): string[] {
  return scopes.flatMap((scope) => (scope.startsWith('write_') ? [scope, `read_${scope.slice(6)}`] : [scope]));
}
export type ScopeDetail = { granted: string[]; optional: string[] };
const isScopes = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((scope) => typeof scope === 'string');
/** What Insignia misses. Throws when Shopify's answer is not valid or a missing permission can't be asked for. */
export function permissionNeeds(detail: ScopeDetail): PermissionNeeds & { granted: string[] } {
  if (!isScopes(detail.granted) || !isScopes(detail.optional)) throw new Error('Invalid scope response');
  const granted = withImpliedReadScopes(detail.granted);
  const missing = (scopes: string[]) => scopes.filter((scope) => !granted.includes(scope));
  const checkout = missing(['read_cart_transforms', 'read_validations']);
  const product = missing(['write_products', 'read_publications']);
  if ([...checkout, ...product].some((scope) => !detail.optional.includes(scope)))
    throw new Error('Permissions unavailable');
  return { checkout, product, granted };
}
export function initialPermissionState(): PermissionState {
  return {
    phase: 'idle',
    attempt: 0,
    operation: 'check',
    missing: [],
    missingProduct: [],
    status: null,
    access: null,
    setupAccess: null,
    orderAccess: null,
    productAccess: null,
    blocked: false,
  };
}
export function permissionReducer(state: PermissionState, event: PermissionEvent): PermissionState {
  if (event.type === 'operation-started') {
    if (event.attempt <= state.attempt) return state;
    return {
      ...initialPermissionState(),
      attempt: event.attempt,
      operation: event.operation,
      phase: event.operation === 'check' ? 'checking' : 'requesting',
    };
  }
  if (event.attempt !== state.attempt || (state.phase !== 'checking' && state.phase !== 'requesting')) return state;
  switch (event.type) {
    case 'scopes-observed':
      return {
        ...state,
        missing: event.needs.checkout,
        missingProduct: event.needs.product,
        blocked: accessReadBlocked(event.needs),
        setupAccess: event.needs.checkout.length === 0,
        orderAccess: event.granted.includes('read_orders'),
        productAccess: {
          canWriteProducts: event.granted.includes('write_products'),
          canReadPublications: event.granted.includes('read_publications'),
        },
      };
    case 'access-observed':
      return { ...state, access: event.access };
    case 'verification-finished': {
      const status = event.needs.product.includes('write_products')
        ? state.operation === 'check'
          ? 'allow-product-setup'
          : 'product-setup-needed'
        : event.needs.checkout.length
          ? state.operation === 'checkout-consent'
            ? 'checkout-setup-needed'
            : 'allow-checkout-checks'
          : 'access-checked';
      return { ...state, phase: 'ready', status };
    }
    case 'consent-declined':
      return {
        ...state,
        phase: 'ready',
        blocked: accessReadBlocked(event.requested),
        setupAccess: state.operation === 'checkout-consent' ? false : null,
        status: state.operation === 'checkout-consent' ? 'checkout-declined' : 'product-declined',
      };
    case 'verification-failed':
      return {
        ...state,
        phase: event.refused ? 'idle' : 'failed',
        status: event.refused
          ? null
          : state.operation === 'check'
            ? 'check-failed'
            : state.operation === 'checkout-consent'
              ? 'checkout-result-unknown'
              : 'product-result-unknown',
      };
  }
}
