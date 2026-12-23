import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import {
  createObservability,
  DATABASE_POOLS,
  databasePoolErrorReporter,
  describeAdminFailureCause,
  describeUnexpectedError,
} from '../dist/index.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parseRecord(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  assert(isRecord(value));
  return value;
}
function lastLine(output: string): string {
  const line = output.trim().split('\n').at(-1);
  assert(line !== undefined);
  return line;
}

test('structured runtime events cannot emit arbitrary payload or credential fields', async () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.info('webhook_enqueued', {
    inboxId: '01234567-89ab-4cde-8123-456789abcdef',
    topic: 'app/uninstalled',
    // @ts-expect-error Deliberately inject extra private fields to prove runtime omission.
    authorization: 'Bearer synthetic-access-SECRET',
    clientSecret: 'synthetic-client-SECRET',
    hmac: 'synthetic-hmac-SECRET',
    accessToken: 'synthetic-access-SECRET',
    refreshToken: 'synthetic-refresh-SECRET',
    wrappingKey: 'synthetic-key-SECRET',
    rawBody: 'synthetic-body-SECRET',
    payload: { customer: 'synthetic-customer-SECRET' },
    nested: { authorization: 'nested-SECRET' },
  });
  const record = parseRecord(output.trim());
  assert.equal(record.event, 'webhook_enqueued');
  assert.equal(record.inboxId, '01234567-89ab-4cde-8123-456789abcdef');
  assert.equal(record.topic, 'app/uninstalled');
  logger.info('webhook_enqueued', {
    inboxId: 'synthetic-access-SECRET',
    topic: 'customer/SECRET',
    // @ts-expect-error Deliberately inject an unlisted class to prove runtime omission.
    errorClass: 'synthetic-refresh-SECRET',
  });
  assert.doesNotMatch(output, /SECRET|customer|Bearer|rawBody|payload|clientSecret/);
});

test('metric labels are fixed outcomes and never contain tenant or delivery IDs', async () => {
  const { metrics, registry } = createObservability();
  metrics.webhook('received');
  metrics.webhook('duplicate');
  metrics.webhook('rejected');
  metrics.webhook('enqueue_failure');
  metrics.usageQualification('success');
  metrics.usageQualification('failure');
  // @ts-expect-error Invalid metric label must also reject at runtime.
  assert.throws(() => metrics.usageQualification('private-shop-id'), /metric outcome/);
  metrics.inbox('success');
  metrics.inbox('failure');
  metrics.queue('retry');
  metrics.queue('failure');
  metrics.refresh('success');
  metrics.refresh('transient');
  metrics.refresh('reauth_required');
  metrics.refreshContention();
  metrics.resolution('resolved');
  metrics.resolution('unresolved');
  metrics.unresolvedBacklog(3);
  metrics.artworkCleanupReview(2);
  assert.throws(() => metrics.artworkCleanupReview(-1), /artwork cleanup review/);
  // @ts-expect-error Tenant identifiers must never become metric labels.
  assert.throws(() => metrics.webhook('shop_105501393179'), /metric outcome/);
  assert.throws(() => metrics.unresolvedBacklog(-1), /backlog/);
  const text = await registry.metrics();
  assert.match(text, /insignia_usage_qualification_pass_total\{outcome="success"\} 1/);
  assert.match(text, /insignia_usage_qualification_pass_total\{outcome="failure"\} 1/);
  assert.match(text, /insignia_webhook_total\{outcome="enqueue_failure"\} 1/);
  assert.match(text, /insignia_unresolved_inbox_backlog 3/);
  assert.match(text, /insignia_artwork_cleanup_review_rows 2/);
  assert.doesNotMatch(text, /105501393179|shop_id|domain|delivery_id/);
});

// deployment/alerts and the Prometheus scrape depend on these exact names, labels, types and text format.
// The fixtures were captured from prom-client 15.1.3 before the move to @prometheus-io/client.
test('metrics exposition stays byte-compatible with the recorded snapshot', async () => {
  const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
  const fresh = createObservability();
  assert.equal(fresh.registry.contentType, 'text/plain; version=0.0.4; charset=utf-8');
  assert.equal(await fresh.registry.metrics(), await fixture('exposition-initial.prom'));

  const { metrics, registry } = createObservability();
  metrics.webhook('received');
  metrics.webhook('received');
  metrics.inbox('deferred');
  metrics.queue('retry');
  metrics.refresh('reauth_required');
  metrics.refreshContention();
  metrics.resolution('failed');
  metrics.usageQualification('success');
  metrics.publicationAbandonment('flagged');
  metrics.publicationHoldsFlagged(4);
  metrics.artworkCleanupReview(2);
  metrics.unresolvedBacklog(3);
  assert.equal(await registry.metrics(), await fixture('exposition-recorded.prom'));
});

test('retention alerts carry only fixed categories and bounded counts', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.error('queue_job_rejected', {
    errorClass: 'PrivacyRetentionBlocked',
    count: 3,
    // @ts-expect-error Deliberately inject private fields to prove runtime omission.
    customerId: 'SECRET',
    rawBody: 'SECRET',
    error: new Error('SECRET'),
  });
  const record = parseRecord(output.trim());
  assert.equal(record.errorClass, 'PrivacyRetentionBlocked');
  assert.equal(record.count, 3);
  assert.deepEqual(Object.keys(record).sort(), ['count', 'errorClass', 'event', 'level', 'time']);
  assert.doesNotMatch(output, /SECRET|customerId|rawBody/);
});

test('running cleanup failures retain actionable categories without arbitrary error details', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  for (const errorClass of [
    'ARTWORK_CLEANUP_UNAVAILABLE',
    'MERCHANT_PREVIEW_CLEANUP_UNAVAILABLE',
    'BUYER_PAYLOAD_CLEANUP_UNAVAILABLE',
    'OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE',
  ]) {
    // @ts-expect-error Deliberately inject an arbitrary Error to verify omission.
    logger.error('queue_job_rejected', { errorClass, error: new Error('SECRET'), rawBody: 'SECRET' });
    assert.equal(parseRecord(lastLine(output)).errorClass, errorClass);
  }
  // One asset's failure is a warning with its consecutive attempt count; review is its own class (#474).
  logger.warn('queue_job_rejected', { errorClass: 'ARTWORK_CLEANUP_NEEDS_REVIEW', attempt: 12 });
  const { event, errorClass, attempt, level } = parseRecord(lastLine(output));
  assert.deepEqual(
    { event, errorClass, attempt, level },
    { event: 'queue_job_rejected', errorClass: 'ARTWORK_CLEANUP_NEEDS_REVIEW', attempt: 12, level: 40 },
  );
  // @ts-expect-error Deliberately inject an arbitrary Error to verify omission.
  logger.error('queue_job_rejected', { errorClass: 'UNTRUSTED_SECRET', error: new Error('SECRET') });
  assert.equal(parseRecord(lastLine(output)).errorClass, undefined);
  assert.doesNotMatch(output, /SECRET|rawBody/);
});

test('worker failure detail keeps only finite kinds, digit versions, known states and own-code sites', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const shopId = '0cb4bd8b-0000-4000-8000-000000000001';
  logger.error('queue_job_rejected', {
    errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
    shopId,
    installationGeneration: '2',
    failureKind: 'uninstall_subscription.unavailable',
    providerCode: 'HTTP_401',
    credentialVersion: '1',
    credentialState: 'active',
    credentialAccessExpired: true,
    errorSite: 'apps/worker/src/purchase-runner.ts:116',
  });
  const kept = parseRecord(lastLine(output));
  assert.equal(kept.shopId, shopId);
  assert.equal(kept.installationGeneration, '2');
  assert.equal(kept.failureKind, 'uninstall_subscription.unavailable');
  assert.equal(kept.providerCode, 'HTTP_401');
  assert.equal(kept.credentialVersion, '1');
  assert.equal(kept.credentialState, 'active');
  assert.equal(kept.credentialAccessExpired, true);
  assert.equal(kept.errorSite, 'apps/worker/src/purchase-runner.ts:116');

  logger.error('queue_job_rejected', {
    errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
    shopId: 'SECRET-shop.myshopify.com',
    installationGeneration: '0',
    // @ts-expect-error Deliberately inject an unknown failure kind.
    failureKind: 'SECRET provider text',
    // @ts-expect-error Deliberately inject an unknown provider code.
    providerCode: 'SECRET',
    credentialVersion: 'v1',
    // @ts-expect-error Deliberately inject an unknown credential state.
    credentialState: 'SECRET',
    // @ts-expect-error Deliberately inject a non-boolean expiry flag.
    credentialAccessExpired: 'yes',
    errorSite: '/home/SECRET/apps/worker/src/purchase-runner.ts:116',
  });
  const dropped = parseRecord(lastLine(output));
  for (const key of [
    'shopId',
    'installationGeneration',
    'failureKind',
    'providerCode',
    'credentialVersion',
    'credentialState',
    'credentialAccessExpired',
    'errorSite',
  ])
    assert.equal(dropped[key], undefined, key);
  assert.equal(dropped.errorClass, 'PURCHASE_DISCOVERY_UNAVAILABLE');
  assert.doesNotMatch(output, /SECRET|myshopify/);
});

test('worker failure diagnostics keep only numeric HTTP error statuses', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  for (const status of [400, 404, 599, 399, 600, 404.5, Number.NaN, Number.POSITIVE_INFINITY, '404', 'SECRET']) {
    logger.error('queue_job_rejected', {
      errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
      failureKind: 'order_read.provider_unavailable',
      // @ts-expect-error Deliberately inject unvalidated statuses into the logger.
      httpStatus: status,
    });
    const line = parseRecord(lastLine(output));
    assert.equal(line.httpStatus, status === 400 || status === 404 || status === 599 ? status : undefined);
    assert.equal(line.errorClass, 'PURCHASE_DISCOVERY_UNAVAILABLE');
  }
  assert.doesNotMatch(output, /SECRET/);
});

test('admin auth diagnostics emit only a bounded stage and independent correlation, never identity or secrets', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.info('admin_authentication', {
    authStage: 'ONLINE_EXCHANGE_REFRESH_REQUIRED',
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    // @ts-expect-error Deliberately inject private fields to prove runtime omission.
    authorization: 'Bearer SECRET',
    accessToken: 'SECRET',
    clientSecret: 'SECRET',
    rawBody: { token: 'SECRET' },
    staffId: 'SECRET',
    sessionId: 'SECRET',
    query: 'id_token=SECRET',
    error: new Error('SECRET'),
  });
  const record = parseRecord(output.trim());
  assert(typeof record.correlationId === 'string');
  assert(record.authStage === 'ONLINE_EXCHANGE_REFRESH_REQUIRED');
  const authStage = record.authStage;
  assert.equal(record.authStage, 'ONLINE_EXCHANGE_REFRESH_REQUIRED');
  assert.equal(record.correlationId, '01234567-89ab-4cde-8123-456789abcdef');
  assert.equal(record.statusClass, 'refresh');
  assert.equal(typeof record.time, 'number');
  assert.deepEqual(Object.keys(record).sort(), ['authStage', 'correlationId', 'event', 'level', 'statusClass', 'time']);
  assert.doesNotMatch(output, /SECRET|Bearer|staffId|sessionId|rawBody|query|error/);
  assert.throws(() =>
    // @ts-expect-error Runtime auth-stage admission rejects unknown categories.
    logger.info('admin_authentication', { authStage: 'SECRET', correlationId: record.correlationId }),
  );
  assert.throws(() => logger.info('admin_authentication', { authStage, correlationId: 'SECRET' }));
  assert.doesNotMatch(output, /SECRET/);
  output = '';
  logger.warn('admin_authentication', {
    authStage: 'INSTALLATION_PROVIDER_READ_FAILED',
    providerCode: 'THROTTLED',
    correlationId: record.correlationId,
  });
  const provider = parseRecord(output.trim());
  assert.equal(provider.providerCode, 'THROTTLED');
  assert.equal(provider.level, 40);
  output = '';
  logger.info('admin_authentication', {
    authStage: 'AUTHENTICATION_SUCCEEDED',
    adminRoute: 'catalog',
    correlationId: record.correlationId,
  });
  assert.equal(parseRecord(output.trim()).adminRoute, 'catalog');
  assert.throws(() =>
    logger.info('admin_authentication', {
      authStage: 'AUTHENTICATION_SUCCEEDED',
      // @ts-expect-error A request path never becomes a route name.
      adminRoute: '/api/admin/products?shop=SECRET',
      correlationId: String(record.correlationId),
    }),
  );
  assert.throws(() =>
    logger.warn('admin_authentication', {
      authStage: 'INSTALLATION_PROVIDER_READ_FAILED',
      // @ts-expect-error Provider messages never become a diagnostic code.
      providerCode: 'Throttled: SECRET',
      correlationId: String(record.correlationId),
    }),
  );
  assert.doesNotMatch(output, /SECRET/);
  // #913: a background installation refresh reports its duration in whole milliseconds; nothing else does.
  output = '';
  logger.warn('admin_authentication', {
    authStage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    providerCode: 'HTTP_429',
    durationMs: 612.4,
    correlationId: String(record.correlationId),
  });
  const refresh = parseRecord(output.trim());
  assert.equal(refresh.durationMs, 612);
  output = '';
  logger.warn('admin_authentication', {
    authStage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    failureStage: 'INSTALLATION_BOOTSTRAP_STALE_STATE',
    durationMs: 3,
    correlationId: String(record.correlationId),
  });
  assert.equal(parseRecord(output.trim()).failureStage, 'INSTALLATION_BOOTSTRAP_STALE_STATE');
  output = '';
  logger.warn('admin_authentication', {
    authStage: 'INSTALLATION_REFRESH_AHEAD_REJECTED',
    failureStage: 'CURRENT_INSTALLATION_MISSING_OR_INACTIVE',
    durationMs: 3,
    correlationId: String(record.correlationId),
  });
  assert.equal(parseRecord(output.trim()).failureStage, 'CURRENT_INSTALLATION_MISSING_OR_INACTIVE');
  assert.equal(refresh.statusClass, 'failure');
  output = '';
  logger.info('admin_authentication', {
    authStage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED',
    durationMs: 0,
    correlationId: String(record.correlationId),
  });
  assert.equal(parseRecord(output.trim()).statusClass, 'success');
  output = '';
  logger.info('admin_authentication', {
    authStage: 'INSTALLATION_REFRESH_AHEAD_SUPERSEDED',
    failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
    durationMs: 5,
    correlationId: String(record.correlationId),
  });
  const superseded = parseRecord(output.trim());
  // Two waits of publishing that ended at their limit are told apart, with no detail but the stage.
  for (const authStage of ['ONLINE_EXCHANGE_WAIT_LIMIT_REACHED', 'PUBLISH_CALL_WAIT_LIMIT_REACHED'] as const) {
    output = '';
    logger.info('admin_authentication', { authStage, correlationId: String(record.correlationId) });
    const { level, time: _time, ...line } = parseRecord(output.trim());
    assert.equal(level, 30);
    assert.deepEqual(line, {
      event: 'admin_authentication',
      authStage,
      correlationId: record.correlationId,
      statusClass: 'failure',
    });
  }
  assert.equal(superseded.level, 30);
  assert.equal(superseded.failureStage, 'UNINSTALL_ENROLLMENT_FAILED');
  assert.equal(superseded.durationMs, 5);
  for (const invalid of [
    { authStage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED', durationMs: -1 },
    { authStage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED', durationMs: Number.NaN },
    { authStage: 'INSTALLATION_REFRESH_AHEAD_REJECTED', durationMs: 'SECRET' },
    { authStage: 'AUTHENTICATION_SUCCEEDED', durationMs: 5 },
    { authStage: 'INSTALLATION_REFRESH_AHEAD_FAILED', failureStage: 'Stale: SECRET' },
    { authStage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED', failureStage: 'TENANT_READ_FAILED' },
  ])
    assert.throws(() =>
      // @ts-expect-error Deliberately invalid durations.
      logger.info('admin_authentication', { ...invalid, correlationId: String(record.correlationId) }),
    );
  for (const stage of [
    'BEARER_MISSING',
    'BEARER_MALFORMED',
    'SESSION_TOKEN_SIGNATURE_REJECTED',
    'SESSION_TOKEN_AUDIENCE_REJECTED',
    'SESSION_TOKEN_TIME_REJECTED',
    'SESSION_TOKEN_FORMAT_REJECTED',
    'SESSION_TOKEN_REJECTED',
    'AUTHENTICATED_ACTOR_REJECTED',
    'SESSION_IDENTITY_REJECTED',
    'INSTALLATION_BOOTSTRAP_CREATED_SUCCEEDED',
    'INSTALLATION_BOOTSTRAP_REUSED_SUCCEEDED',
    'INSTALLATION_BOOTSTRAP_REINSTALLED_SUCCEEDED',
    'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH',
    'INSTALLATION_BOOTSTRAP_STALE_STATE',
    'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED',
    'INSTALLATION_BOOTSTRAP_WRITE_FAILED',
  ] as const) {
    output = '';
    logger.info('admin_authentication', {
      authStage: stage,
      correlationId: record.correlationId,
      // @ts-expect-error Deliberately inject private fields to prove runtime omission.
      accessToken: 'SECRET',
      staffId: 'SECRET',
      sessionId: 'SECRET',
      authorization: 'Bearer SECRET',
      rawResponse: { token: 'SECRET' },
      query: 'id_token=SECRET&shop=SECRET&host=SECRET',
      error: new Error('SECRET'),
    });
    const result = parseRecord(output.trim());
    assert.equal(result.authStage, stage);
    assert.equal(result.statusClass, stage.endsWith('_SUCCEEDED') ? 'success' : 'failure');
    assert.deepEqual(Object.keys(result).sort(), Object.keys(record).sort());
    assert.doesNotMatch(output, /SECRET|staffId|error/);
  }
});

test('complete retention counts survive above the sample bound but unsafe or private values are omitted', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  for (const count of [101, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, -1, 1.5, Infinity, NaN, '101']) {
    logger.error('queue_job_rejected', {
      errorClass: 'PrivacyRetentionBlocked',
      // @ts-expect-error Includes a nonnumeric count to verify runtime omission.
      count,
      rawBody: 'SECRET',
      customerId: 'SECRET',
    });
  }
  const records = output.trim().split('\n').map(parseRecord);
  assert(records[0] && records[1]);
  assert.equal(records[0].count, 101);
  assert.equal(records[1].count, Number.MAX_SAFE_INTEGER);
  for (const record of records.slice(2)) assert.equal(Object.hasOwn(record, 'count'), false);
  assert.doesNotMatch(output, /SECRET|rawBody|customerId/);
});

test('buyer review-required logging retains only its finite diagnostic and correlation fields', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.error('buyer_request_failed', {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'cart-state',
    errorClass: 'ReviewRequired',
    // @ts-expect-error Private payloads must be omitted at runtime too.
    capability: 'private-capability-SECRET',
    properties: { carrier: 'signed-carrier-SECRET' },
    message: 'exception-message-SECRET',
  });
  const entry = parseRecord(output.trim());
  assert.equal(entry.errorClass, 'ReviewRequired');
  assert.equal(entry.buyerStage, 'cart-state');
  assert.equal(entry.correlationId, '01234567-89ab-4cde-8123-456789abcdef');
  assert.doesNotMatch(output, /SECRET|capability|carrier|properties|message/);
});

test('an unexpected guest artwork failure logs as a buyer failure at the artwork stage', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.error('buyer_request_failed', {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'artwork',
    errorClass: 'UnexpectedFailure',
  });
  const entry = parseRecord(output.trim());
  assert.equal(entry.buyerStage, 'artwork');
  assert.equal(entry.errorClass, 'UnexpectedFailure');
  // Guest session issue and the emailed customer-artwork link are buyer-side too.
  for (const buyerStage of ['artwork-session', 'customer-artwork'] as const) {
    logger.error('buyer_request_failed', {
      correlationId: '01234567-89ab-4cde-8123-456789abcdef',
      buyerStage,
      errorClass: 'TypeError',
    });
    assert.deepEqual(parseRecord(lastLine(output)), {
      level: 50,
      time: parseRecord(lastLine(output)).time,
      event: 'buyer_request_failed',
      buyerStage,
      correlationId: '01234567-89ab-4cde-8123-456789abcdef',
      errorClass: 'TypeError',
    });
  }
  for (const buyerStage of ['artwork-sessions', 'customer', '/api/customer-artwork/v1']) {
    assert.throws(
      () =>
        logger.error('buyer_request_failed', {
          correlationId: '01234567-89ab-4cde-8123-456789abcdef',
          buyerStage: buyerStage as never,
          errorClass: 'TypeError',
        }),
      /Invalid buyer failure diagnostic/,
    );
  }
});

test('expected buyer outcomes log as rejections with the same finite fields; BUSY logs at warn', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.info('buyer_request_rejected', {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'quote-proposals',
    errorClass: 'DatabaseLockTimeout',
    // @ts-expect-error Private payloads must be omitted at runtime too.
    message: 'exception-message-SECRET',
  });
  const entry = parseRecord(output.trim());
  assert.equal(entry.level, 30);
  assert.equal(entry.event, 'buyer_request_rejected');
  assert.equal(entry.errorClass, 'DatabaseLockTimeout');
  assert.doesNotMatch(output, /SECRET|message/);
  output = '';
  // Sustained lock timeouts and Shopify throttling stay visible above info.
  logger.warn('buyer_request_rejected', {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'quote-proposals',
    errorClass: 'ProviderReadUnavailable',
    // @ts-expect-error Private payloads must be omitted at runtime too.
    message: 'exception-message-SECRET',
  });
  const warned = parseRecord(output.trim());
  assert.equal(warned.level, 40);
  assert.equal(warned.errorClass, 'ProviderReadUnavailable');
  assert.doesNotMatch(output, /SECRET|message/);
  assert.throws(
    () =>
      logger.info('buyer_request_rejected', {
        correlationId: '01234567-89ab-4cde-8123-456789abcdef',
        buyerStage: 'quote-proposals',
        // @ts-expect-error Deliberately inject an unlisted class to prove runtime rejection.
        errorClass: 'SECRET-class',
      }),
    /Invalid buyer failure diagnostic/,
  );
});

test('proposal failure stage is finite, optional, and never serializes secret-bearing errors', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.error('buyer_request_failed', {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'quote-proposals',
    errorClass: 'UnexpectedFailure',
    proposalStage: 'persistence',
    // @ts-expect-error Runtime privacy check includes forbidden fields.
    error: Object.assign(new Error('SECRET-message'), { cause: new Error('SECRET-cause') }),
    stack: 'SECRET-stack',
    payload: 'SECRET-payload',
  });
  assert.equal(parseRecord(output.trim()).proposalStage, 'persistence');
  assert.doesNotMatch(output, /SECRET|message|stack|payload|cause/);
  assert.throws(
    () =>
      logger.error('buyer_request_failed', {
        correlationId: '01234567-89ab-4cde-8123-456789abcdef',
        buyerStage: 'quote-proposals',
        errorClass: 'UnexpectedFailure',
        // @ts-expect-error Deliberately invalid diagnostic stage.
        proposalStage: 'SECRET-url',
      }),
    /Invalid buyer proposal failure stage/,
  );
});

test('buyer timing summaries whitelist every nested span and reject unbounded payloads', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const timing = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    operation: 'proposal' as const,
    outcome: 'success' as const,
    totalMs: 20,
    truncated: false,
    spans: [
      {
        id: 1,
        parentId: null,
        stage: 'prepare' as const,
        offsetMs: 0,
        durationMs: 20,
        outcome: 'success' as const,
        secret: 'SECRET',
      },
    ],
    secret: 'SECRET',
  };
  logger.info('buyer_request_timing', { timing });
  assert.equal(parseRecord(output.trim()).totalMs, 20);
  assert.doesNotMatch(output, /SECRET|secret/);
  assert.throws(
    () => logger.info('buyer_request_timing', { timing: { ...timing, spans: Array(65).fill(timing.spans[0]) } }),
    /timing/,
  );
  assert.throws(() => logger.info('buyer_request_timing', { timing: { ...timing, totalMs: Infinity } }), /timing/);
  const first = timing.spans[0];
  assert.ok(first);
  output = '';
  logger.info('buyer_request_timing', {
    timing: { ...timing, outcome: 'failure', spans: [{ ...first, outcome: 'unfinished' }] },
  });
  assert.match(output, /"outcome":"unfinished"/);
  assert.doesNotMatch(output, /SECRET|secret/);
  assert.throws(
    () =>
      logger.info('buyer_request_timing', {
        timing: { ...timing, spans: [{ ...first, stage: 'SECRET' as never }] },
      }),
    /timing/,
  );
  // #962: why the Market availability branch answered or fell back, and where its token came from.
  output = '';
  logger.info('buyer_request_timing', {
    timing: { ...timing, market: { market: 'not_visible', token: 'created', secret: 'SECRET' } as never },
  });
  assert.deepEqual(parseRecord(output.trim()).market, { market: 'not_visible', token: 'created' });
  output = '';
  logger.info('buyer_request_timing', { timing: { ...timing, market: { market: 'no_scope' } } });
  assert.deepEqual(parseRecord(output.trim()).market, { market: 'no_scope' });
  output = '';
  logger.info('buyer_request_timing', {
    timing: { ...timing, market: { market: 'provider_unavailable', token: 'created', seesProducts: false } },
  });
  assert.deepEqual(parseRecord(output.trim()).market, {
    market: 'provider_unavailable',
    token: 'created',
    seesProducts: false,
  });
  for (const market of [
    { market: 'SECRET' },
    { market: 'answered', token: 'SECRET' },
    { market: 'answered', seesProducts: 'SECRET' },
  ])
    assert.throws(
      () => logger.info('buyer_request_timing', { timing: { ...timing, market: market as never } }),
      /timing/,
    );
});

test('guest artwork timing lines whitelist a bounded vocabulary', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const artworkTiming = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    operation: 'status' as const,
    outcome: 'success' as const,
    httpStatus: 200,
    totalMs: 12,
    assetId: 'ae771020-1f54-47ab-a8af-48b1eb7de3d2',
    state: 'INSPECTING' as const,
    secret: 'SECRET',
  };
  logger.info('artwork_request_timing', { artworkTiming });
  const line = parseRecord(output.trim());
  assert.equal(line.event, 'artwork_request_timing');
  assert.equal(line.operation, 'status');
  assert.equal(line.state, 'INSPECTING');
  assert.equal(line.assetId, artworkTiming.assetId);
  assert.doesNotMatch(output, /SECRET|secret/);
  output = '';
  logger.info('artwork_request_timing', {
    artworkTiming: {
      ...artworkTiming,
      operation: 'begin',
      outcome: 'failure',
      httpStatus: 503,
      failure: 'INSPECTION_UNAVAILABLE',
      assetId: undefined,
      state: undefined,
    },
  });
  assert.match(output, /"failure":"INSPECTION_UNAVAILABLE"/);
  output = '';
  logger.info('artwork_request_timing', {
    artworkTiming: {
      ...artworkTiming,
      operation: 'begin',
      outcome: 'failure',
      httpStatus: 429,
      failure: 'RATE_LIMITED',
      assetId: undefined,
      state: undefined,
    },
  });
  assert.match(output, /"failure":"RATE_LIMITED"/);
  for (const invalid of [
    { ...artworkTiming, operation: 'download' },
    { ...artworkTiming, totalMs: -1 },
    { ...artworkTiming, httpStatus: 99 },
    { ...artworkTiming, state: 'SECRET' },
    { ...artworkTiming, failure: 'SECRET' },
    { ...artworkTiming, assetId: 'not-an-asset' },
    { ...artworkTiming, correlationId: 'SECRET' },
  ])
    assert.throws(() => logger.info('artwork_request_timing', { artworkTiming: invalid as never }), /artwork timing/);
});

test('admin configuration rejections log only the command and a bounded reason code', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.info('admin_config_rejected', {
    configAction: 'save',
    rejectionCode: 'CONFIG_POLICY_INVALID',
    // @ts-expect-error Deliberately inject merchant content to prove runtime omission.
    draft: { title: 'SECRET' },
    message: 'SECRET',
    path: 'selectedSetup.SECRET',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 30,
    time: entry.time,
    event: 'admin_config_rejected',
    configAction: 'save',
    rejectionCode: 'CONFIG_POLICY_INVALID',
  });
  assert.throws(() => logger.info('admin_config_rejected', { configAction: 'save', rejectionCode: 'secret text' }));
  assert.throws(() =>
    // @ts-expect-error Unknown command actions are rejected.
    logger.info('admin_config_rejected', { configAction: 'SECRET', rejectionCode: 'DRAFT_INVALID' }),
  );
  assert.doesNotMatch(output, /SECRET|secret text/);
});

test('a stopped publication preparation logs only its bounded step name', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.warn('publication_preparation_stopped', {
    preparationStage: 'SIGNING_AFTER_READ_CONFIG_BEFORE',
    // @ts-expect-error Deliberately inject private content to prove runtime omission.
    idToken: 'SECRET',
    shopId: 'SECRET',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 40,
    time: entry.time,
    event: 'publication_preparation_stopped',
    preparationStage: 'SIGNING_AFTER_READ_CONFIG_BEFORE',
  });
  assert.throws(() => logger.warn('publication_preparation_stopped', { preparationStage: 'secret text' }));
  assert.throws(() => logger.warn('publication_preparation_stopped', {}));
  assert.doesNotMatch(output, /SECRET|secret text/);
});

test('a new store’s Function blocking stage is logged by name only', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.info('store_functions_blocking', {
    functionBlockingStage: 'PROMOTED',
    // @ts-expect-error Deliberately inject private content to prove runtime omission.
    accessToken: 'SECRET',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 30,
    time: entry.time,
    event: 'store_functions_blocking',
    functionBlockingStage: 'PROMOTED',
  });
  const correlationId = '01234567-89ab-4cde-8123-456789abcdef';
  logger.info('store_functions_blocking', { functionBlockingStage: 'WAITING', correlationId });
  assert.equal(parseRecord(lastLine(output)).correlationId, correlationId);
  assert.throws(() =>
    logger.info('store_functions_blocking', { functionBlockingStage: 'WAITING', correlationId: 'secret text' }),
  );
  // @ts-expect-error Only the closed stage names are accepted.
  assert.throws(() => logger.info('store_functions_blocking', { functionBlockingStage: 'secret text' }));
  assert.throws(() => logger.info('store_functions_blocking', {}));
  assert.doesNotMatch(output, /SECRET|secret text/);
});

test('#936: an unstored accepted refresh is logged at error with the shop id and stage only', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  const shopId = '0b6ad3a4-55d4-4f0e-9c49-0e7c1c3f2a10';
  logger.error('offline_credential_refresh_unpersisted', {
    shopId,
    unpersistedStage: 'store_failed',
    installationGeneration: '1',
    // @ts-expect-error Deliberately inject private content to prove runtime omission.
    accessToken: 'SECRET',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 50,
    time: entry.time,
    event: 'offline_credential_refresh_unpersisted',
    shopId,
    unpersistedStage: 'store_failed',
  });
  logger.error('offline_credential_refresh_unpersisted', { shopId, unpersistedStage: 'claim_stale' });
  assert.equal(parseRecord(lastLine(output)).unpersistedStage, 'claim_stale');
  assert.throws(() =>
    // @ts-expect-error Only the closed stage names are accepted.
    logger.error('offline_credential_refresh_unpersisted', { shopId, unpersistedStage: 'secret text' }),
  );
  assert.throws(() => logger.error('offline_credential_refresh_unpersisted', { unpersistedStage: 'store_failed' }));
  assert.throws(() => logger.error('offline_credential_refresh_unpersisted', { shopId: 'not-a-shop' }));
  assert.doesNotMatch(output, /SECRET|secret text/);
});

test('an unexpected admin failure logs only its route, method, class, code and own-code site', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.error('admin_request_failed', {
    adminFailure: {
      adminRoute: 'product-config-command',
      httpMethod: 'POST',
      errorClass: 'DatabaseError',
      errorCode: '42P01',
      errorSite: 'dist/server/chunks/merchant-config_Ab1-c.mjs:120',
      correlationId: '01234567-89ab-4cde-8123-456789abcdef',
      // @ts-expect-error Deliberately inject private content to prove runtime omission.
      message: 'SECRET',
    },
    shopId: '01234567-89ab-4cde-8123-456789abcdef',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 50,
    time: entry.time,
    event: 'admin_request_failed',
    adminRoute: 'product-config-command',
    httpMethod: 'POST',
    errorClass: 'DatabaseError',
    errorCode: '42P01',
    errorSite: 'dist/server/chunks/merchant-config_Ab1-c.mjs:120',
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
  });
  logger.error('admin_request_failed', {
    adminFailure: { adminRoute: 'catalog', httpMethod: 'GET', errorClass: 'Error' },
  });
  assert.deepEqual(Object.keys(parseRecord(lastLine(output))).sort(), [
    'adminRoute',
    'errorClass',
    'event',
    'httpMethod',
    'level',
    'time',
  ]);
  for (const adminRoute of [
    'preferences',
    'merchant-media',
    'merchant-artwork',
    'artwork-link',
    'purchases',
  ] as const) {
    logger.error('admin_request_failed', { adminFailure: { adminRoute, httpMethod: 'POST', errorClass: 'Error' } });
    assert.equal(parseRecord(lastLine(output)).adminRoute, adminRoute);
  }
  logger.warn('admin_request_failed', {
    adminFailure: {
      adminRoute: 'catalog',
      httpMethod: 'GET',
      errorClass: 'CatalogReadError',
      providerCode: 'HTTP_401',
      errorKind: 'http_error',
      httpStatus: 409,
      shopId: '01234567-89ab-4cde-8123-456789abcdef',
      correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    },
  });
  const provider = parseRecord(lastLine(output));
  assert.deepEqual(provider, {
    level: 40,
    time: provider.time,
    event: 'admin_request_failed',
    adminRoute: 'catalog',
    httpMethod: 'GET',
    errorClass: 'CatalogReadError',
    providerCode: 'HTTP_401',
    errorKind: 'http_error',
    httpStatus: 409,
    shopId: '01234567-89ab-4cde-8123-456789abcdef',
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
  });
  const valid = { adminRoute: 'catalog', httpMethod: 'GET', errorClass: 'Error' } as const;
  const invalidFailures: unknown[] = [
    {},
    { ...valid, adminRoute: '/api/admin/products/123/config' },
    { ...valid, httpMethod: 'SECRET' },
    { ...valid, errorClass: 'connection to db.secret.example failed' },
    { ...valid, errorClass: `E${'x'.repeat(64)}` },
    { ...valid, errorCode: 'secret text' },
    { ...valid, errorCode: `E${'X'.repeat(64)}` },
    { ...valid, errorSite: '/home/secret/apps/web/src/server/x.ts:1' },
    { ...valid, errorSite: 'dist/server/x.mjs:1 password=secret' },
    { ...valid, errorSite: 'dist/server/x.mjs?token=secret:1' },
    { ...valid, errorSite: `dist/${'a/'.repeat(120)}x.mjs:1` },
    { ...valid, correlationId: 'secret text' },
    { ...valid, adminRoute: 'purchase' },
    { ...valid, providerCode: 'Unauthorized SECRET' },
    { ...valid, errorKind: 'secret text' },
    { ...valid, httpStatus: 200 },
    { ...valid, httpStatus: 'SECRET' },
    { ...valid, shopId: 'alpha.myshopify.com' },
  ];
  for (const invalid of invalidFailures)
    assert.throws(() => logger.error('admin_request_failed', { adminFailure: invalid as never }));
  assert.doesNotMatch(output, /SECRET|secret/);
});

test('an unexpected webhook or operator failure logs only its route, class, code and own-code site', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.error('system_request_failed', {
    systemFailure: {
      systemRoute: 'shopify-webhook',
      errorClass: 'DatabaseError',
      errorCode: '57P01',
      errorSite: 'dist/server/chunks/shopify-webhook_Ab1-c.mjs:88',
      // @ts-expect-error Private payloads must be omitted at runtime too.
      message: 'hmac=SECRET for shop.myshopify.com',
    },
    ...({ shopDomain: 'shop.myshopify.com' } as object),
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 50,
    time: entry.time,
    event: 'system_request_failed',
    systemRoute: 'shopify-webhook',
    errorClass: 'DatabaseError',
    errorCode: '57P01',
    errorSite: 'dist/server/chunks/shopify-webhook_Ab1-c.mjs:88',
  });
  for (const systemRoute of ['shopify-webhook', 'shopify-webhook-setup', 'internal-metrics'] as const) {
    logger.error('system_request_failed', { systemFailure: { systemRoute, errorClass: 'Error' } });
    assert.deepEqual(Object.keys(parseRecord(lastLine(output))).sort(), [
      'errorClass',
      'event',
      'level',
      'systemRoute',
      'time',
    ]);
    assert.equal(parseRecord(lastLine(output)).systemRoute, systemRoute);
  }
  const valid = { systemRoute: 'internal-metrics', errorClass: 'Error' } as const;
  const invalidFailures: unknown[] = [
    undefined,
    {},
    { ...valid, systemRoute: '/api/webhooks/uninstall/abc' },
    { ...valid, systemRoute: 'catalog' },
    { ...valid, errorClass: 'connection to db.secret.example failed' },
    { ...valid, errorCode: 'secret text' },
    { ...valid, errorSite: '/home/secret/apps/web/src/server/x.ts:1' },
  ];
  for (const invalid of invalidFailures)
    assert.throws(
      () => logger.error('system_request_failed', { systemFailure: invalid as never }),
      /Invalid system failure diagnostic/,
    );
  assert.doesNotMatch(output, /SECRET|secret|myshopify|message/);
});

test('an unexpected error is reduced to its class, short code and first own-code frame', () => {
  const error = Object.assign(new TypeError('token=SECRET for shop.myshopify.com'), { code: 'ERR_SECRET_THING' });
  error.stack = [
    'TypeError: token=SECRET for shop.myshopify.com',
    '    at Parser.parse (/srv/insignia/web/node_modules/.pnpm/pg@8.16.3/node_modules/pg/lib/parser.js:10:3)',
    '    at node:internal/process/task_queues:105:5',
    '    at read (file:///srv/insignia/web/dist/server/chunks/merchant-config_Ab1-c.mjs?v=SECRET:120:7)',
    '    at handle (/srv/insignia/web/dist/server/entry.mjs:9:1)',
  ].join('\n');
  assert.deepEqual(describeUnexpectedError(error), {
    errorClass: 'TypeError',
    errorCode: 'ERR_SECRET_THING',
    errorSite: 'dist/server/chunks/merchant-config_Ab1-c.mjs:120',
  });
  const workspace = new Error('x');
  workspace.stack =
    'Error: x\n    at Object.<anonymous> (/srv/insignia/web/node_modules/@insignia/database/dist/core.js:44:9)';
  assert.deepEqual(describeUnexpectedError(workspace), {
    errorClass: 'Error',
    errorSite: '@insignia/database/dist/core.js:44',
  });
  const source = new Error('x');
  source.stack = 'Error: x\n    at /home/someone/insignia/apps/web/src/server/admin/http.ts:451:11';
  assert.deepEqual(describeUnexpectedError(source), {
    errorClass: 'Error',
    errorSite: 'apps/web/src/server/admin/http.ts:451',
  });
  class Bad extends Error {}
  Object.defineProperty(Bad, 'name', { value: 'not a class name' });
  const thirdParty = Object.assign(new Bad('x'), { code: 'lower case secret' });
  thirdParty.stack = 'Error: x\n    at f (/srv/insignia/web/node_modules/pg/lib/client.js:1:1)';
  assert.deepEqual(describeUnexpectedError(thirdParty), { errorClass: 'Error' });
  assert.deepEqual(describeUnexpectedError('SECRET'), { errorClass: 'Error' });
  assert.deepEqual(describeUnexpectedError(null), { errorClass: 'Error' });
});

test('publication timing lines whitelist a bounded stage vocabulary and integer milliseconds', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const span = {
    id: 1,
    parentId: null,
    stage: 'preparation' as const,
    offsetMs: 120,
    durationMs: 5400,
    outcome: 'success' as const,
    secret: 'SECRET',
  };
  const publicationTiming = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    outcome: 'accepted' as const,
    state: 'ACTIVE',
    totalMs: 31000,
    truncated: false,
    spans: [span, { ...span, id: 2, parentId: 1, stage: 'release-collect' as const, offsetMs: 300 }],
    shop: 'SECRET.myshopify.com',
  };
  logger.info('publication_request_timing', { publicationTiming });
  const line = parseRecord(lastLine(output));
  assert.equal(line.event, 'publication_request_timing');
  assert.equal(line.totalMs, 31000);
  assert.equal(line.outcome, 'accepted');
  assert.equal(line.state, 'ACTIVE');
  assert.deepEqual(
    (line.spans as Record<string, unknown>[]).map((item) => [item.id, item.parentId, item.stage]),
    [
      [1, null, 'preparation'],
      [2, 1, 'release-collect'],
    ],
  );
  assert.doesNotMatch(output, /SECRET|secret/);
  assert.equal(line.calls, undefined);
  // #656 O4: the per-kind Shopify call summary, with nothing but its counts and milliseconds.
  output = '';
  const call = { kind: 'status-write' as const, count: 2, totalMs: 1400, maxMs: 750, failures: 0 };
  logger.info('publication_request_timing', {
    publicationTiming: {
      ...publicationTiming,
      spans: [...publicationTiming.spans, { ...span, id: 3, parentId: null, stage: 'status-write' as const }],
      calls: [
        { kind: 'availability-read' as const, count: 12, totalMs: 2400, maxMs: 260, failures: 1 },
        { ...call, productId: 'SECRET', secret: 'SECRET' } as typeof call,
      ],
    },
  });
  const withCalls = parseRecord(lastLine(output));
  assert.deepEqual(withCalls.calls, [
    { kind: 'availability-read', count: 12, totalMs: 2400, maxMs: 260, failures: 1 },
    call,
  ]);
  assert.equal((withCalls.spans as Record<string, unknown>[])[2]?.stage, 'status-write');
  assert.doesNotMatch(output, /SECRET|secret/);
  output = '';
  logger.info('publication_request_timing', {
    publicationTiming: { ...publicationTiming, outcome: 'failure', state: undefined },
  });
  assert.doesNotMatch(lastLine(output), /"state"/);
  for (const invalid of [
    { ...publicationTiming, calls: [{ ...call, kind: 'SECRET' }] },
    { ...publicationTiming, calls: [call, call] },
    { ...publicationTiming, calls: [{ ...call, failures: 3 }] },
    { ...publicationTiming, calls: [{ ...call, count: 0, failures: 0 }] },
    { ...publicationTiming, calls: [{ ...call, maxMs: 1401 }] },
    { ...publicationTiming, calls: [{ ...call, totalMs: 1.5 }] },
    { ...publicationTiming, calls: Array.from({ length: 6 }, () => call) },
    { ...publicationTiming, calls: 'SECRET' },
    { ...publicationTiming, totalMs: 1.5 },
    { ...publicationTiming, outcome: 'SECRET' },
    { ...publicationTiming, state: 'shop.myshopify.com' },
    { ...publicationTiming, correlationId: 'SECRET' },
    { ...publicationTiming, spans: Array.from({ length: 65 }, (_, index) => ({ ...span, id: index + 1 })) },
    { ...publicationTiming, spans: [{ ...span, stage: 'SECRET' }] },
    { ...publicationTiming, spans: [{ ...span, parentId: 7 }] },
    { ...publicationTiming, spans: [{ ...span, durationMs: -1 }] },
  ])
    assert.throws(
      () => logger.info('publication_request_timing', { publicationTiming: invalid as never }),
      /publication timing/,
    );
});

test('config request timing logs operation, outcome and finite stage spans only (#713)', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const span = {
    id: 1,
    parentId: null,
    stage: 'transaction' as const,
    offsetMs: 12,
    durationMs: 40,
    outcome: 'success' as const,
    draft: 'SECRET',
  };
  const configTiming = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    operation: 'save' as const,
    outcome: 'success' as const,
    totalMs: 900,
    truncated: false,
    spans: [
      span,
      { ...span, id: 2, parentId: null, stage: 'product-read' as const },
      // #945: the Free product check's own span.
      { ...span, id: 3, parentId: null, stage: 'free-product-read' as const },
    ],
    shop: 'SECRET.myshopify.com',
  };
  logger.info('config_request_timing', { configTiming });
  const line = parseRecord(lastLine(output));
  assert.equal(line.event, 'config_request_timing');
  assert.equal(line.operation, 'save');
  assert.equal(line.outcome, 'success');
  assert.equal(line.totalMs, 900);
  assert.deepEqual(
    (line.spans as Record<string, unknown>[]).map((item) => item.stage),
    ['transaction', 'product-read', 'free-product-read'],
  );
  assert.doesNotMatch(output, /SECRET/);
  for (const invalid of [
    { ...configTiming, operation: 'publish' },
    { ...configTiming, outcome: 'SECRET' },
    { ...configTiming, totalMs: -1 },
    { ...configTiming, correlationId: 'SECRET' },
    { ...configTiming, spans: [{ ...span, stage: 'release-collect' }] },
  ])
    assert.throws(() => logger.info('config_request_timing', { configTiming: invalid as never }), /timing/);
});

test('market refusal reason and numeric Market ID pass the buyer filter; anything else is rejected or dropped', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const base = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'config',
    errorClass: 'UnsupportedMarket',
  } as const;
  logger.info('buyer_request_rejected', {
    ...base,
    refusalReason: 'CURRENCY_UNSUPPORTED',
    storefrontMarketId: '99',
  });
  const entry = parseRecord(output.trim());
  assert.equal(entry.refusalReason, 'CURRENCY_UNSUPPORTED');
  assert.equal(entry.storefrontMarketId, '99');
  output = '';
  // A malformed ID is omitted, never logged as free text.
  logger.info('buyer_request_rejected', {
    ...base,
    refusalReason: 'CURRENCY_RATE_UNAVAILABLE',
    storefrontMarketId: 'SECRET-gid',
  });
  const dropped = parseRecord(output.trim());
  assert.equal(dropped.refusalReason, 'CURRENCY_RATE_UNAVAILABLE');
  assert.equal('storefrontMarketId' in dropped, false);
  assert.doesNotMatch(output, /SECRET/);
  assert.throws(
    () =>
      logger.info('buyer_request_rejected', {
        ...base,
        // @ts-expect-error Deliberately inject an unlisted reason to prove runtime rejection.
        refusalReason: 'SECRET-reason',
      }),
    /Invalid buyer market refusal reason/,
  );
});

test('a buyer failure names its provider failure kind from a finite vocabulary, never provider text', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const base = {
    correlationId: '01234567-89ab-4cde-8123-456789abcdef',
    buyerStage: 'quote-proposals',
    errorClass: 'ProviderReadUnavailable',
    proposalStage: 'availability',
  } as const;
  logger.error('buyer_request_failed', { ...base, providerKind: 'catalog.graphql_error' });
  assert.equal(parseRecord(lastLine(output)).providerKind, 'catalog.graphql_error');
  logger.warn('buyer_request_rejected', { ...base, providerKind: 'shopify_admin.internal_server_error' });
  assert.equal(parseRecord(lastLine(output)).providerKind, 'shopify_admin.internal_server_error');
  logger.warn('buyer_request_rejected', { ...base, providerKind: 'shopify_admin.network' });
  assert.equal(parseRecord(lastLine(output)).providerKind, 'shopify_admin.network');
  // An unlisted kind is omitted; the failure itself is still logged.
  output = '';
  // @ts-expect-error Deliberately inject an unlisted kind to prove runtime omission.
  logger.error('buyer_request_failed', { ...base, providerKind: 'SECRET https://synthetic.myshopify.com' });
  const dropped = parseRecord(output.trim());
  assert.equal(dropped.errorClass, 'ProviderReadUnavailable');
  assert.equal('providerKind' in dropped, false);
  assert.doesNotMatch(output, /SECRET|myshopify/);
});

test('a refused same-origin check logs at warn with method, path and Origin host only', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.warn('request_origin_denied', {
    originDenial: {
      httpMethod: 'POST',
      path: '/api/admin/methods',
      originHost: 'app-staging.insigniacustomizer.com',
      // @ts-expect-error Deliberately inject private content to prove runtime omission.
      cookie: 'SECRET',
    },
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 40,
    time: entry.time,
    event: 'request_origin_denied',
    httpMethod: 'POST',
    path: '/api/admin/methods',
    originHost: 'app-staging.insigniacustomizer.com',
  });
  logger.warn('request_origin_denied', { originDenial: { httpMethod: 'PUT', originHost: 'none' } });
  assert.deepEqual(parseRecord(lastLine(output)), {
    level: 40,
    time: parseRecord(lastLine(output)).time,
    event: 'request_origin_denied',
    httpMethod: 'PUT',
    originHost: 'none',
  });
  assert.throws(() => logger.warn('request_origin_denied', {}));
  assert.throws(() =>
    logger.warn('request_origin_denied', {
      originDenial: { httpMethod: 'POST', path: '/api?token=SECRET', originHost: 'a.example' },
    }),
  );
  assert.throws(() =>
    logger.warn('request_origin_denied', {
      originDenial: { httpMethod: 'POST', path: '/api', originHost: 'https://user:SECRET@a.example' },
    }),
  );
  assert.doesNotMatch(output, /SECRET/);
});

test('an admin failure cause is reduced to a bounded provider code and fixed kind', () => {
  class CatalogFailure extends Error {
    readonly kind: string;
    readonly status?: number;
    constructor(kind: string, status?: number) {
      super('Shopify said SECRET for alpha.myshopify.com');
      this.kind = kind;
      this.status = status;
    }
  }
  assert.deepEqual(describeAdminFailureCause(new CatalogFailure('http_error', 401)), {
    providerCode: 'HTTP_401',
    errorKind: 'http_error',
  });
  assert.deepEqual(describeAdminFailureCause(new CatalogFailure('http_error', 502)), {
    providerCode: 'HTTP_5XX',
    errorKind: 'http_error',
  });
  assert.deepEqual(
    describeAdminFailureCause(
      Object.assign(new Error('SECRET'), { stage: 'INSTALLATION_PROVIDER_READ_FAILED', providerCode: 'THROTTLED' }),
    ),
    { providerCode: 'THROTTLED', errorKind: 'INSTALLATION_PROVIDER_READ_FAILED' },
  );
  assert.deepEqual(describeAdminFailureCause(new CatalogFailure('secret text', 99)), {});
  assert.deepEqual(describeAdminFailureCause(Object.assign(new Error(), { providerCode: 'SECRET' })), {});
  assert.deepEqual(describeAdminFailureCause('SECRET'), {});
});

test('schema ledger drift logs only bounded migration versions at warn', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  logger.warn('schema_ledger_drift', {
    schemaLedger: { missingVersions: ['20261208000200', '20261208000300'], unexpectedVersions: ['20990101000000'] },
    // @ts-expect-error Deliberately inject private content to prove runtime omission.
    databaseUrl: 'postgres://user:SECRET@db/insignia',
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 40,
    time: entry.time,
    event: 'schema_ledger_drift',
    missingVersions: ['20261208000200', '20261208000300'],
    unexpectedVersions: ['20990101000000'],
  });
  logger.warn('schema_ledger_unavailable');
  assert.deepEqual(parseRecord(lastLine(output)), {
    level: 40,
    time: parseRecord(lastLine(output)).time,
    event: 'schema_ledger_unavailable',
  });
  assert.throws(() =>
    logger.warn('schema_ledger_drift', { schemaLedger: { missingVersions: ['SECRET'], unexpectedVersions: [] } }),
  );
  assert.throws(() =>
    logger.warn('schema_ledger_drift', {
      schemaLedger: { missingVersions: Array(1001).fill('1'), unexpectedVersions: [] },
    }),
  );
  assert.throws(() => logger.warn('schema_ledger_drift', {}));
  assert.doesNotMatch(output, /SECRET/);
});

test('a lost pooled connection logs only its pool, error class and code, and never throws', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const lost = Object.assign(new (class DatabaseError extends Error {})('terminating connection for SECRET host'), {
    code: '57P01',
    client: { connectionParameters: { host: '/tmp/SECRET', password: 'SECRET' } },
  });
  databasePoolErrorReporter(logger, 'worker-core')(lost);
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 40,
    time: entry.time,
    event: 'database_pool_client_error',
    databasePool: 'worker-core',
    errorClass: 'DatabaseError',
    errorCode: '57P01',
  });
  databasePoolErrorReporter(logger, 'web-buyer')(new Error('Connection terminated unexpectedly'));
  assert.deepEqual(Object.keys(parseRecord(lastLine(output))).sort(), [
    'databasePool',
    'errorClass',
    'event',
    'level',
    'time',
  ]);
  for (const databasePool of DATABASE_POOLS)
    logger.warn('database_pool_client_error', { databasePoolError: { databasePool, errorClass: 'Error' } });
  for (const invalid of [
    undefined,
    { databasePool: 'postgresql://user:SECRET@db/insignia', errorClass: 'Error' },
    { databasePool: 'worker-core', errorClass: 'connection to SECRET failed' },
    { databasePool: 'worker-core', errorClass: 'Error', errorCode: 'secret text' },
  ])
    assert.throws(
      () => logger.warn('database_pool_client_error', { databasePoolError: invalid as never }),
      /Invalid database pool diagnostic/,
    );
  // It runs inside pg's socket handler: an unlisted pool name drops the line instead of throwing.
  assert.doesNotThrow(() => databasePoolErrorReporter(logger, 'unlisted' as never)(new Error('x')));
  assert.doesNotMatch(output, /SECRET/);
});

test('a drained stop logs only how many publishes ran, how long web waited and how it ended', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const drain = { publications: 2, durationMs: 4200, outcome: 'finished' as const };
  logger.info('web_publications_drained', { publicationDrain: { ...drain, shop: 'SECRET' } as never });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, { level: 30, time: entry.time, event: 'web_publications_drained', ...drain });
  for (const invalid of [
    undefined,
    { ...drain, publications: 0 },
    { ...drain, durationMs: -1 },
    { ...drain, outcome: 'x' },
  ])
    assert.throws(
      () => logger.info('web_publications_drained', { publicationDrain: invalid as never }),
      /Invalid publication drain diagnostic/,
    );
});

test('products left out of a batched eligibility answer log only the error class, site and counts', () => {
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  logger.warn('buyer_eligibility_products_failed', {
    eligibilityFailure: {
      ...describeUnexpectedError(new TypeError('shop SECRET product 123')),
      failedProducts: 2,
      products: 24,
    },
  });
  const entry = parseRecord(lastLine(output));
  assert.deepEqual(entry, {
    level: 40,
    time: entry.time,
    event: 'buyer_eligibility_products_failed',
    errorClass: 'TypeError',
    ...(entry.errorSite === undefined ? {} : { errorSite: entry.errorSite }),
    failedProducts: 2,
    products: 24,
  });
  for (const invalid of [
    undefined,
    { errorClass: 'Error', failedProducts: 0, products: 24 },
    { errorClass: 'Error', failedProducts: 3, products: 2 },
    { errorClass: 'Error', failedProducts: 1.5, products: 2 },
    { errorClass: 'shop SECRET failed', failedProducts: 1, products: 2 },
  ])
    assert.throws(
      () => logger.warn('buyer_eligibility_products_failed', { eligibilityFailure: invalid as never }),
      /Invalid eligibility failure diagnostic/,
    );
  assert.doesNotMatch(output, /SECRET|product 123/);
});
