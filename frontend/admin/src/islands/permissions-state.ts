export type PermissionState = {
  phase: 'idle' | 'checking' | 'ready' | 'failed';
  attempt: number;
  access: { canRead: boolean; canEdit: boolean } | null;
  /** null until Shopify confirmed the scopes that `grantedScopes` requires. */
  orderAccess: boolean | null;
};
export type PermissionEvent =
  | { type: 'check-started'; attempt: number }
  | { type: 'scopes-observed'; attempt: number; granted: string[] }
  | { type: 'access-observed'; attempt: number; access: { canRead: boolean; canEdit: boolean } }
  | { type: 'check-finished'; attempt: number }
  | { type: 'check-failed'; attempt: number; refused: boolean };
/** In Shopify a write scope includes its read scope, and a scope list may name only the write one. */
export function withImpliedReadScopes(scopes: string[]): string[] {
  return scopes.flatMap((scope) => (scope.startsWith('write_') ? [scope, `read_${scope.slice(6)}`] : [scope]));
}
/** Throws when Shopify's answer is not valid or lacks a scope: all are required, so none can be asked for here. */
export function grantedScopes(detail: { granted: string[] }): string[] {
  if (!Array.isArray(detail.granted) || !detail.granted.every((scope) => typeof scope === 'string'))
    throw new Error('Invalid scope response');
  const granted = withImpliedReadScopes(detail.granted);
  if (!['read_cart_transforms', 'read_validations', 'write_products'].every((scope) => granted.includes(scope)))
    throw new Error('Permissions unavailable');
  return granted;
}
export function initialPermissionState(): PermissionState {
  return { phase: 'idle', attempt: 0, access: null, orderAccess: null };
}
export function permissionReducer(state: PermissionState, event: PermissionEvent): PermissionState {
  if (event.type === 'check-started')
    return event.attempt <= state.attempt
      ? state
      : { ...initialPermissionState(), attempt: event.attempt, phase: 'checking' };
  if (event.attempt !== state.attempt || state.phase !== 'checking') return state;
  switch (event.type) {
    case 'scopes-observed':
      return { ...state, orderAccess: event.granted.includes('read_orders') };
    case 'access-observed':
      return { ...state, access: event.access };
    case 'check-finished':
      return { ...state, phase: 'ready' };
    case 'check-failed':
      return { ...state, phase: event.refused ? 'idle' : 'failed' };
  }
}
