import type { MerchantPreferencesView } from '@insignia/contracts';
import { useEffect, useLayoutEffect, useReducer, useRef } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { isShopifyBusy } from '../shared/admin-request.js';
import { hostToast } from '../shared/host-toast.js';
import {
  type createMerchantPreferencesClient,
  MerchantPreferencesConflictError,
} from '../shared/merchant-preferences-client.js';
import {
  initialStoreSwitchState,
  storeSwitchChecked,
  storeSwitchReducer,
  storeSwitchRetry,
} from '../shared/store-switch-state.js';

type Client = ReturnType<typeof createMerchantPreferencesClient>;
/** The page's client and its first read, which all switches share. */
export type StorePreferences = { client: Client; firstRead: Promise<MerchantPreferencesView> };

/** The switch used last, if it had the focus. Only that one takes it back after its save. */
let focusAfterSave: HTMLElement | null = null;

/** One yes/no choice for the whole store, saved at once. */
export default function StoreSwitch({
  id,
  copy,
  preferences,
  enabledIn,
  save,
  retry,
}: {
  id: string;
  copy: 'customerEmail' | 'usageStatistics';
  /** Null until the page has started reading. */
  preferences: StorePreferences | null;
  enabledIn: (view: MerchantPreferencesView) => boolean;
  save: (client: Client, enabled: boolean) => Promise<MerchantPreferencesView>;
  retry: (client: Client, enabled: boolean) => Promise<MerchantPreferencesView>;
}) {
  const { t: translateUi } = useAdminLocale();
  const [state, dispatch] = useReducer(storeSwitchReducer, undefined, () => initialStoreSwitchState());
  const generation = useRef(0);
  const operation = useRef(0);
  const field = useRef<HTMLElementTagNameMap['s-switch']>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  function show(read: Promise<MerchantPreferencesView>) {
    const current = ++generation.current;
    dispatch({ type: 'load-started', generation: current });
    void read
      .then((view) => {
        if (mounted.current)
          dispatch({
            type: 'loaded',
            generation: current,
            enabled: enabledIn(view),
            canEdit: view.canEdit === true,
          });
      })
      .catch(() => {
        if (mounted.current) dispatch({ type: 'load-failed', generation: current });
      });
  }
  useEffect(() => {
    if (preferences) show(preferences.firstRead);
  }, [preferences]);
  async function choose(enabled: boolean, again = false) {
    if (!preferences || state.phase !== 'ready' || !state.canEdit || state.enabled === enabled) return;
    const { client } = preferences;
    // A retry's button leaves with its banner, so focus returns to the switch it changed.
    focusAfterSave = again || document.activeElement === field.current ? field.current : null;
    const current = ++operation.current;
    dispatch({ type: 'change-requested', operation: current, enabled });
    try {
      // Try again resumes the unresolved write alone; only a fresh change sends a new one.
      const view = await (again ? retry : save)(client, enabled);
      if (mounted.current) dispatch({ type: 'save-succeeded', operation: current, enabled: enabledIn(view) });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof MerchantPreferencesConflictError) {
        dispatch({ type: 'save-conflicted', operation: current });
        show(client.refresh());
        return;
      }
      dispatch({ type: 'save-failed', operation: current, reason: isShopifyBusy(error) ? 'busy' : 'failed' });
    }
  }
  const checked = storeSwitchChecked(state);
  const saving = state.phase === 'saving';
  const readOnly = state.phase === 'ready' && !state.canEdit;
  const notice = state.phase === 'ready' || state.phase === 'loading' ? state.notice : null;
  const retryValue = storeSwitchRetry(state);
  useEffect(() => {
    // One confirmation per completed save (operation), not per render or reload.
    if (notice === 'saved') hostToast()?.show(translateUi('settings:storeSwitch.notice.saved'));
  }, [notice, state.operation]);
  useLayoutEffect(() => {
    if (saving || !focusAfterSave || focusAfterSave !== field.current) return;
    focusAfterSave = null;
    // Same as the language field: re-enabling must not leave focus on the document.
    const frame = requestAnimationFrame(() => {
      if (
        !document.activeElement ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement
      )
        field.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [saving]);
  // Shopify's toast confirms an immediate save; the page's own status text is the fallback without a host.
  const status = saving
    ? translateUi('settings:storeSwitch.saving')
    : notice === 'saved' && !hostToast()
      ? translateUi('settings:storeSwitch.notice.saved')
      : '';
  return (
    <s-section heading={translateUi(`settings:${copy}.heading`)}>
      {state.phase === 'unavailable' ? (
        <s-paragraph>{translateUi('settings:storeSwitch.unavailable')}</s-paragraph>
      ) : (
        <s-stack gap="base">
          {/* The status sits with its switch, outside the stack gap, so the empty region adds no space. */}
          <div>
            <s-switch
              id={id}
              ref={field}
              label={translateUi(`settings:${copy}.label`)}
              details={translateUi(readOnly ? `settings:${copy}.readOnly` : `settings:${copy}.details`)}
              checked={checked === true}
              disabled={checked === null || saving || readOnly}
              onChange={(event) => void choose(event.currentTarget.checked)}
            />
            {/* Present before its text changes, so screen readers announce Saving… and the in-page confirmation. */}
            <div role="status" aria-live="polite" aria-atomic="true" data-store-switch-status={id}>
              {status && (
                <s-box paddingBlockStart="small-200">
                  <s-text color="subdued">{status}</s-text>
                </s-box>
              )}
            </div>
          </div>
          {notice && notice !== 'saved' && (
            <s-banner tone={notice === 'changed-elsewhere' ? 'info' : 'warning'}>
              <s-paragraph>{translateUi(`settings:storeSwitch.notice.${notice}`)}</s-paragraph>
              {retryValue !== null && (
                <s-button slot="secondary-actions" onClick={() => void choose(retryValue, true)}>
                  {translateUi('settings:storeSwitch.retry')}
                </s-button>
              )}
            </s-banner>
          )}
        </s-stack>
      )}
    </s-section>
  );
}
