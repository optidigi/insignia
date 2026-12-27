import { useEffect, useReducer, useRef } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { grantedScopes, initialPermissionState, permissionReducer } from './permissions-state';

type ReadinessPermissionsProps = {
  inspect: () => Promise<unknown>;
  onCheckStart?: () => void;
};
type ScopesApi = { query(): Promise<{ granted: string[] }> };
function api(): ScopesApi {
  const scopes = (window as unknown as { shopify?: { scopes?: ScopesApi } }).shopify?.scopes;
  if (!scopes?.query) throw new Error('Scope API unavailable');
  return scopes;
}
async function bounded<T>(task: () => Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Permission check timed out')), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function accessRefused(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'status' in error && (error.status === 401 || error.status === 403)
  );
}
/** Browser scopes only inform. Current server authentication remains authority. */
export default function ReadinessPermissions({ inspect, onCheckStart }: ReadinessPermissionsProps) {
  const { t: translateUi } = useAdminLocale();
  const [state, dispatch] = useReducer(permissionReducer, undefined, initialPermissionState);
  const { access, orderAccess } = state;
  const scopesChecked = orderAccess !== null;
  const busy = state.phase === 'checking';
  const failed = state.phase === 'failed';
  // Once a check has run, a row without a result says so and why; "Not checked" means nobody asked yet.
  const ran = state.attempt > 0 && !busy;
  const unknown = translateUi(
    busy
      ? 'settings:themeTask.checking'
      : ran
        ? 'settings:readinessPermissions.notVerified'
        : 'settings:readinessPermissions.notChecked',
  );
  const inFlight = useRef(false);
  const sequence = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current++;
    };
  }, []);
  function owns(attempt: number) {
    return mounted.current && sequence.current === attempt;
  }
  async function inspectCurrent(attempt: number) {
    const result = await inspect();
    if (
      typeof result === 'object' &&
      result !== null &&
      'version' in result &&
      result.version === 'm5-admin-technical-readiness-v1' &&
      'canRead' in result &&
      typeof result.canRead === 'boolean' &&
      'canEdit' in result &&
      typeof result.canEdit === 'boolean'
    ) {
      if (owns(attempt))
        dispatch({ type: 'access-observed', attempt, access: { canRead: result.canRead, canEdit: result.canEdit } });
    } else throw new Error('Invalid readiness response');
  }
  async function check() {
    if (inFlight.current) return;
    inFlight.current = true;
    const attempt = ++sequence.current;
    dispatch({ type: 'check-started', attempt });
    try {
      onCheckStart?.();
      const granted = grantedScopes(await bounded(() => api().query(), 10_000));
      if (!owns(attempt)) return;
      dispatch({ type: 'scopes-observed', attempt, granted });
      await inspectCurrent(attempt);
      if (owns(attempt)) dispatch({ type: 'check-finished', attempt });
    } catch (error) {
      if (owns(attempt)) dispatch({ type: 'check-failed', attempt, refused: accessRefused(error) });
    } finally {
      if (sequence.current === attempt) inFlight.current = false;
    }
  }
  return (
    <s-stack gap="large">
      <s-section
        heading={translateUi('settings:readinessPermissions.accessChecks')}
        subheading={translateUi('settings:readinessPermissions.checkProductConfigurationAccessAndSetupPermissions')}
      >
        <s-stack gap="base">
          <s-box>
            <s-stack gap="small">
              <div class="admin-permission-heading">
                <div class="admin-permission-title">
                  <s-heading>{translateUi('settings:readinessPermissions.yourProductAccess')}</s-heading>
                </div>
                <div class="admin-permission-status">
                  <s-badge tone={access ? (access.canEdit ? 'success' : 'warning') : 'neutral'}>
                    {access
                      ? access.canEdit
                        ? translateUi('settings:readinessPermissions.canEdit')
                        : access.canRead
                          ? translateUi('settings:readinessPermissions.viewOnly')
                          : translateUi('settings:readinessPermissions.unavailable')
                      : unknown}
                  </s-badge>
                </div>
              </div>
              <s-paragraph color="subdued">
                {access
                  ? access.canEdit
                    ? translateUi('settings:readinessPermissions.canEditDescription')
                    : access.canRead
                      ? translateUi('settings:readinessPermissions.staffWrite')
                      : translateUi('settings:readinessPermissions.unverifiedDescription')
                  : !ran
                    ? translateUi('settings:readinessPermissions.accessDescription')
                    : // Only a refused read leaves the phase idle after a check.
                      state.phase === 'idle'
                      ? translateUi('settings:readinessPermissions.unverifiedDescription')
                      : translateUi('settings:readinessPermissions.unfinishedDescription')}
              </s-paragraph>
              {scopesChecked && (
                <s-paragraph>
                  {translateUi('settings:readinessPermissions.productPermissionSummary', {
                    productEditing: translateUi('settings:readinessPermissions.granted'),
                  })}
                </s-paragraph>
              )}
            </s-stack>
          </s-box>
          <s-divider />
          <s-box>
            <s-stack gap="small">
              <div class="admin-permission-heading">
                <div class="admin-permission-title">
                  <s-heading>{translateUi('settings:readinessPermissions.checkoutSetupChecks')}</s-heading>
                </div>
                <div class="admin-permission-status">
                  <s-badge tone={scopesChecked ? 'success' : 'neutral'}>
                    {scopesChecked ? translateUi('settings:readinessPermissions.allowed') : unknown}
                  </s-badge>
                </div>
              </div>
              <s-paragraph color="subdued">
                {translateUi(
                  'settings:readinessPermissions.readAccessToCartTransformsAndCheckoutValidationsTheseChecksDoNotChangeYourStore',
                )}
              </s-paragraph>
              {ran && !scopesChecked && (
                <s-paragraph>{translateUi('settings:readinessPermissions.unfinishedDescription')}</s-paragraph>
              )}
            </s-stack>
          </s-box>
          <s-divider />
          <s-box>
            <s-stack gap="small">
              <div class="admin-permission-heading">
                <div class="admin-permission-title">
                  <s-heading>{translateUi('settings:readinessPermissions.ordersAndArtwork')}</s-heading>
                </div>
                <div class="admin-permission-status">
                  <s-badge tone={orderAccess === true ? 'success' : orderAccess === false ? 'warning' : 'neutral'}>
                    {orderAccess === true
                      ? translateUi('settings:readinessPermissions.orderAllowed')
                      : orderAccess === false
                        ? translateUi('settings:readinessPermissions.orderNeeded')
                        : unknown}
                  </s-badge>
                </div>
              </div>
              <s-paragraph color="subdued">
                {translateUi('settings:readinessPermissions.requiresShopifyOrderAccess')}
              </s-paragraph>
              {ran && orderAccess === null && (
                <s-paragraph>{translateUi('settings:readinessPermissions.unfinishedDescription')}</s-paragraph>
              )}
              {orderAccess === false && (
                <s-paragraph>
                  {translateUi(
                    'settings:readinessPermissions.theStoreOwnerCanReviewInsigniaSOrderPermissionsInShopify',
                  )}
                </s-paragraph>
              )}
            </s-stack>
          </s-box>
          <s-divider />
          {(failed || state.phase === 'ready') && (
            <div role={failed ? 'alert' : 'status'}>
              <s-paragraph tone={failed ? 'critical' : 'neutral'}>
                {translateUi(
                  failed ? 'settings:permissionStatus.check-failed' : 'settings:permissionStatus.access-checked',
                )}
              </s-paragraph>
            </div>
          )}
          <s-stack direction="inline" gap="small">
            <s-button variant="primary" loading={busy} disabled={busy} onClick={() => void check()}>
              {translateUi('settings:readinessPermissions.checkAccess')}
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
      <s-paragraph color="subdued">
        {translateUi('settings:readinessPermissions.manageInsigniaSPermissionsInShopifySAppSettings')}
      </s-paragraph>
    </s-stack>
  );
}
