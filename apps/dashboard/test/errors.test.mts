import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_FAILURE_ROUTES,
  BUYER_PROVIDER_KINDS,
  RUNTIME_ERROR_CLASSES,
  WORKER_FAILURE_KINDS,
} from '@insignia/observability';
import {
  browserErrorReport,
  type ErrorReport,
  exceptionProperties,
  loggedErrorReport,
  processCrashReport,
} from '@insignia/observability/error-report';
import alertWorker from '../../../deployment/alerts/worker.mts';
import { errorIssue } from '../src/lib/issues.ts';

const now = new Date('2026-12-29T12:00:00Z');
/** As PostHog hands it to the dashboard. */
const shown = (report: ErrorReport, hoursAgo = 1) => {
  const [first] = exceptionProperties(report).$exception_list;
  const lastSeenAt = new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
  return errorIssue(
    {
      id: 'e1',
      title: first?.type ?? '',
      detail: first?.value ?? '',
      times: 3,
      stores: 1,
      firstSeenAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt,
      days: [],
      url: 'https://eu.posthog.com',
      storeRefs: [],
      asked: null,
    },
    now,
  );
};
const job = (errorClass: string, more: object = {}) =>
  loggedErrorReport('worker', 'queue_job_rejected', { errorClass, ...more });
const buyer = (more: object) =>
  loggedErrorReport('server', 'buyer_request_failed', { errorClass: 'ProviderReadUnavailable', ...more });
const page = (surface: 'admin' | 'designer' | 'site', source?: Parameters<typeof browserErrorReport>[3]) =>
  browserErrorReport(surface, { type: 'TypeError', file: 'a.js', line: 3, column: 9 }, {}, source);

test('every real report has plain words here and is accepted by the alert Worker', async () => {
  const reports = [
    ...RUNTIME_ERROR_CLASSES.map((errorClass) => job(errorClass)),
    ...RUNTIME_ERROR_CLASSES.flatMap((errorClass) =>
      WORKER_FAILURE_KINDS.map((failureKind) => job(errorClass, { failureKind })),
    ),
    loggedErrorReport('worker', 'designer_day_stuck', {}),
    ...BUYER_PROVIDER_KINDS.map((providerKind) => buyer({ providerKind, buyerStage: 'config' })),
    ...ADMIN_FAILURE_ROUTES.map((adminRoute) =>
      loggedErrorReport('server', 'admin_request_failed', {
        errorClass: 'TypeError',
        adminRoute,
        errorSite: 'dist/server/pages/[...id].mjs:12',
        errorFunction: '<anonymous>',
      }),
    ),
    loggedErrorReport('server', 'web_listen_failed', {}),
    page('designer'),
    page('site'),
    page('admin', { file: 'src/a.tsx', line: 4, function: 'const x = "jan@example.com, x";' }),
    processCrashReport('worker', new TypeError('jan@example.com')),
  ];
  const secret = 'test-only-issues-key-that-is-at-least-32-characters';
  for (const report of reports) {
    const [first] = exceptionProperties(report).$exception_list;
    assert.doesNotMatch(first?.value ?? '', /jan|const/);
    const issue = shown(report);
    if (issue)
      assert.doesNotMatch(
        `${issue.title} ${issue.words.what} ${issue.words.todo}`.replace('API client', ''),
        /[A-Z]{2}|_|\w\.\w+_/,
        first?.value,
      );
    const answer = await alertWorker.fetch(
      new Request('https://alerts.example/v1/issues', {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          event: '$error_tracking_issue_created',
          eventId: 'e1',
          environment: 'production',
          project: 1,
          fingerprint: report.fingerprint,
          name: first?.type,
          description: first?.value,
        }),
      }),
      {
        RELAY_SECRET: '',
        ISSUES_SECRET: secret,
        MONITOR: { getByName: () => ({ fetch: async () => new Response() }) },
        ALERT_EMAIL: { send: async () => {} },
      },
    );
    assert.equal(answer.status, 200, first?.value);
  }
});

test('only our own faults are called a bug', () => {
  const says = (report: ErrorReport) => {
    const issue = shown(report);
    return issue && [issue.state, issue.title];
  };
  const shopify = ['wait', 'Shopify didn’t answer'];
  assert.deepEqual(says(page('designer')), ['bug', 'Crash in the Designer']);
  assert.deepEqual(says(page('site')), ['bug', 'Crash on our website']);
  assert.deepEqual(says(processCrashReport('worker', new Error())), ['bug', 'Crash in the background']);
  assert.deepEqual(says(job('PURCHASE_DISCOVERY_UNAVAILABLE', { failureKind: 'unexpected.error' })), [
    'bug',
    'New orders can’t be processed',
  ]);
  assert.deepEqual(says(job('PRODUCT_PRESENCE_UNAVAILABLE', { failureKind: 'shopify_admin.timeout' })), shopify);
  assert.deepEqual(
    says(job('PRODUCT_PRESENCE_UNAVAILABLE', { failureKind: 'catalog.http_error', httpStatus: 503 })),
    shopify,
  );
  for (const [httpStatus, title, state = 'wait'] of [
    [402, 'This store is frozen by Shopify'],
    [403, 'This store may be blocked by Shopify', 'bad'],
    [404, 'This store may be closed'],
    [423, 'This store is locked by Shopify'],
  ] as const)
    assert.deepEqual(
      says(job('PRODUCT_PRESENCE_UNAVAILABLE', { failureKind: 'catalog.http_error', httpStatus })),
      [state, title],
      title,
    );
  assert.deepEqual(
    says(
      job('UNINSTALL_ENROLLMENT_UNAVAILABLE', {
        failureKind: 'uninstall_subscription.unavailable',
        providerCode: 'THROTTLED',
      }),
    ),
    shopify,
  );
  assert.deepEqual(says(buyer({ providerKind: 'shop_context.network' })), shopify);
  assert.equal(says(buyer({ providerKind: 'contextual_pricing.invalid_money' }))?.[0], 'bug');
  const admin = (details: Record<string, string>) => says(loggedErrorReport('server', 'admin_request_failed', details));
  assert.deepEqual(admin({ errorClass: 'PartnerSubscriptionError', errorCode: 'NETWORK_OR_TIMEOUT' }), shopify);
  assert.equal(admin({ errorClass: 'PartnerSubscriptionError', errorCode: 'AUTH_OR_PERMISSION' })?.[0], 'bad');
  assert.deepEqual(admin({ errorClass: 'ArtworkStorageError', errorCode: 'UNAVAILABLE' }), [
    'wait',
    'The storage for files didn’t answer',
  ]);
  const reconciled = (more: object) =>
    says(job('PURCHASE_RECOVERY_UNAVAILABLE', { failureKind: 'order_read.provider_order_error', ...more }));
  assert.deepEqual(reconciled({ httpStatus: 500 }), shopify);
  assert.equal(reconciled({})?.[0], 'bug');
  for (const providerKind of ['shop_context.access_denied', 'variant_availability.access_denied'])
    assert.equal(says(buyer({ providerKind }))?.[0], 'bad', providerKind);
  assert.equal(says(job('ANALYTICS_DELETION_UNAVAILABLE'))?.[0], 'bad');
});

test('an outage that is over and what the database shows are not listed, but a lasting bug is', () => {
  const outage = buyer({ providerKind: 'shop_context.network' });
  assert.ok(shown(outage, 23));
  assert.equal(shown(outage, 25), null);
  assert.ok(shown(page('designer'), 24 * 20));
  const orders = 'PURCHASE_DISCOVERY_UNAVAILABLE';
  for (const failureKind of ['order_read.throttled', 'credential.reauth_required'])
    assert.equal(shown(job(orders, { failureKind })), null, failureKind);
  for (const event of ['queue_job_rejected', 'webhook_process_failed'] as const) {
    const errorClass = event === 'queue_job_rejected' ? orders : 'ProcessingError';
    const failed = (failureKind: string, httpStatus: number) =>
      shown(loggedErrorReport('worker', event, { errorClass, failureKind, httpStatus }));
    const refused = failed('order_read.access_denied', 401);
    assert.deepEqual([refused?.state, refused?.title], ['bad', 'Insignia lost access to a store'], event);
    assert.equal(failed('order_read.provider_unavailable', 402), null, 'the dashboard shows a frozen store itself');
  }
  assert.ok(shown(job(orders, { failureKind: 'order_read.invalid_provider_shape' })));
  assert.equal(shown(job('ShopPrivacyAuthorityRequired')), null);
});

test('an error from before this format still has words', () => {
  const old = { ...page('designer'), value: 'page_crashed' };
  assert.equal(shown(old)?.title, 'Crash on a page of Insignia');
});
