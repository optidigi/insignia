/** Local-only UI scenarios. Never grants access, changes billing or creates privacy requests. */
import type { BillingView } from '../../../src/shared/billing-view.js';

export const settingsExamples = {
  storefront: [
    ['not-added', 'Before adding Insignia'],
    ['active', 'Active in the published theme'],
    ['unavailable', 'Storefront embed unavailable'],
    ['unknown', 'Theme status not available'],
    ['unsupported', 'Status check not supported'],
    ['error', 'Check failed with retry'],
    ['outside', 'Open outside Shopify'],
  ],
  billing: [
    ['trial', 'Trial'],
    ['active', 'Active subscription'],
    ['development', 'Development test terms'],
    ['cancelling', 'Cancellation scheduled'],
    ['pending', 'Change pending'],
    ['cancelling-pending', 'Cancellation scheduled with change pending'],
    ['inactive', 'No active subscription'],
    ['unverified', 'Status not verified'],
    ['unverified-cancelling', 'Unrecognised plan with cancellation scheduled'],
    ['error', 'Service unavailable'],
    ['denied', 'Access unavailable'],
    ['expired', 'Session expired'],
  ],
  permissions: [
    ['initial', 'Before checking access'],
    ['allowed', 'Access available'],
    ['product-missing', 'Product setup permission needed'],
    ['missing', 'Permission needed'],
    ['view-only', 'View-only staff access'],
    ['declined', 'Permission declined'],
    ['uncertain', 'Permission result unknown'],
    ['error', 'Check unavailable'],
    ['denied', 'Access unavailable'],
    ['expired', 'Session expired'],
  ],
  translations: [
    ['initial', 'No translations yet'],
    ['loading', 'Translations loading'],
    ['load-error', 'Language list unavailable'],
    ['save-error', 'Save failed with edits retained'],
    ['read-only', 'View-only staff access'],
  ],
} as const;

export type TranslationsPreviewStoragePort = {
  read(): Promise<unknown | null>;
  write(record: unknown): Promise<void>;
  remove(): Promise<void>;
};

/** Local error/loading ports used only by the settings preview harness. */
export function createTranslationsPreviewStoragePort(example: string): TranslationsPreviewStoragePort {
  let storedRecord: unknown | null = null;
  const readOnly = example === 'read-only';
  return {
    read() {
      if (example === 'loading') return new Promise<never>(() => {});
      if (example === 'load-error') return Promise.reject(new Error('Synthetic translations read failed'));
      return Promise.resolve(storedRecord);
    },
    async write(record) {
      if (example === 'save-error') throw new Error('Synthetic translations save failed');
      if (readOnly) throw new Error('Synthetic translations storage is read-only');
      storedRecord = record;
    },
    async remove() {
      if (readOnly) throw new Error('Synthetic translations storage is read-only');
      storedRecord = null;
    },
  };
}

export function settingsArea(path: string): keyof typeof settingsExamples | null {
  return path === '/admin/settings/billing'
    ? 'billing'
    : path === '/admin/settings/permissions'
      ? 'permissions'
      : path === '/admin/settings/storefront'
        ? 'storefront'
        : path === '/admin/settings/translations'
          ? 'translations'
          : null;
}
export function settingsPreviewResponse(path: string, example: string): { status: number; body: unknown } | undefined {
  if (!['/api/admin/billing', '/api/admin/readiness'].includes(path)) return;
  if (example === 'denied' || example === 'expired' || example === 'error')
    return {
      status: example === 'denied' ? 403 : example === 'expired' ? 401 : 503,
      body: { code: example === 'denied' ? 'FORBIDDEN' : example === 'expired' ? 'UNAUTHORIZED' : 'UNAVAILABLE' },
    };
  if (path === '/api/admin/readiness' && example === 'product-missing')
    return { status: 403, body: { code: 'FORBIDDEN' } };
  if (path === '/api/admin/readiness')
    return {
      status: 200,
      body: {
        version: 'm5-admin-technical-readiness-v1',
        canRead: example !== 'no-access',
        canEdit: !['no-access', 'view-only'].includes(example),
      },
    };
  if (path === '/api/admin/billing') {
    const billing: BillingView = {
      status:
        example === 'trial' || example === 'development'
          ? 'trial'
          : example === 'inactive'
            ? 'inactive'
            : example === 'unverified' || example === 'unverified-cancelling'
              ? 'unavailable'
              : 'active',
      observedAt: '2026-10-25T10:30:00Z',
      trialEndsAt: ['trial', 'development'].includes(example) ? '2026-11-08T10:30:00Z' : null,
      currentCycle: ['trial', 'development', 'inactive', 'unverified', 'unverified-cancelling'].includes(example)
        ? null
        : { startTime: '2026-10-15T10:30:00Z', endTime: '2026-11-14T10:30:00Z' },
      scheduledCancellation: ['cancelling', 'cancelling-pending', 'unverified-cancelling'].includes(example),
      pendingChange: example === 'pending' || example === 'cancelling-pending',
      newActionsAllowed: !['inactive', 'unverified', 'unverified-cancelling'].includes(example),
      standardPrice: { amount: '49.99', currency: 'USD', intervalDays: 30 },
      recurringPrice: ['inactive', 'unverified', 'unverified-cancelling'].includes(example)
        ? null
        : { amount: example === 'development' ? '0.00' : '49.99', currency: 'USD', billingPeriod: 'EVERY_30_DAYS' },
      developmentTerms: example === 'development',
      managementUrl: '/__preview/settings/billing-handoff',
    };
    return { status: 200, body: billing };
  }
  return;
}
