import type { StoreStopStatus } from '@insignia/contracts';
import type { RuntimeEvent } from './events.js';
import type { RuntimeErrorClass } from './worker.js';

/** `wait`: solves itself. `bad`: the owner or a store has to act. `bug`: our own code failed or our work is stuck. */
export type ErrorState = 'wait' | 'bad' | 'bug';
type Story = { title: string; what: string; state?: ErrorState; todo?: string; next?: string };

export const COPY_REPORT = 'Copy the report and send it to the developer.';
export const COPY_REPORT_SHORT = 'Copy the report';

const orders = {
  title: 'New orders can’t be processed',
  what: 'New orders come in later. None get lost.',
};
const uninstall = {
  title: 'An uninstall may be missed',
  what: 'We may not hear that a store removed Insignia.',
};
const oldData = {
  title: 'Deleting old data is stuck',
  what: 'Old data is still stored.',
};
const deletion = {
  title: 'A deletion request is stuck',
  what: 'Data that must be deleted within 30 days is still stored.',
};
const message = {
  title: 'A message from Shopify wasn’t processed',
  what: 'It failed or came too late.',
};
const access = {
  title: 'Access to a store wasn’t renewed',
  what: 'Insignia can’t read orders or change products at this store.',
};
const refused = {
  title: 'Insignia lost access to a store',
  what: 'Shopify refuses our access, or a permission is missing.',
  state: 'bad',
  todo: `Ask the store with the lost connection to open Insignia once. No such store? ${COPY_REPORT}`,
  next: 'Ask the store to open Insignia',
} as const;
const severalStores = `Several stores at once? ${COPY_REPORT}`;
const goesOn = 'Nothing. Insignia continues by itself when';
/**
 * The store itself is out of use, by the status of Shopify's answer. The dashboard has the same words. A 403 can also be
 * about our access, so it doesn't solve itself.
 */
export const STORE_STOP_WORDS: Record<StoreStopStatus, Story & { todo: string }> = {
  402: {
    title: 'This store is frozen by Shopify',
    what: 'The store has an unpaid bill at Shopify. Insignia can’t read orders or change products.',
    todo: `${goesOn} the store has paid Shopify.`,
  },
  403: {
    title: 'This store may be blocked by Shopify',
    what: 'One of three: Shopify refuses our access, a permission is missing, or Shopify closed the store for fraud. Insignia can’t read orders or change products.',
    state: 'bad',
    todo: `Ask the store to open Insignia once. ${severalStores}`,
    next: refused.next,
  },
  404: {
    title: 'This store may be closed',
    what: 'Shopify finds no store at this address. Insignia can’t read orders or change products.',
    todo: `${goesOn} the store is back. ${severalStores}`,
  },
  423: {
    title: 'This store is locked by Shopify',
    what: 'A problem with the store’s Shopify account, or too many requests. Insignia can’t read orders or change products.',
    todo: `${goesOn} Shopify opens the store again.`,
  },
};
const background = {
  title: 'Background work stopped',
  what: 'New orders wait. It starts again by itself.',
};
const start = {
  title: 'Insignia couldn’t start',
  what: 'A part of Insignia doesn’t work.',
};
const keys = {
  title: 'Security keys don’t match',
  what: 'Shopify may refuse customized products at checkout.',
};
const artworkCheck = {
  title: 'Artwork can’t be checked',
  what: 'Shoppers can’t finish their design.',
};

const CLASSES: Record<RuntimeErrorClass, Story> = {
  CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE: {
    title: 'Artwork emails can’t be sent',
    what: 'Customers don’t get the email that asks for their artwork.',
  },
  QueueStartupError: start,
  ProcessingError: message,
  RefreshError: access,
  TransientPayloadExpired: message,
  WebhookQueueExhausted: message,
  TransientPayloadExpiredUnresolved: message,
  PrivacyRetentionBlocked: deletion,
  PrivacyReceiptUnprocessed: deletion,
  UnknownPayloadRetentionBlocked: message,
  UnsupportedPayloadRetentionBlocked: message,
  UninstallRecoveryUnresolved: uninstall,
  WEBHOOK_RETENTION_UNAVAILABLE: oldData,
  UNINSTALL_RECOVERY_UNAVAILABLE: uninstall,
  PURCHASE_RECOVERY_UNAVAILABLE: orders,
  PURCHASE_DISCOVERY_UNAVAILABLE: orders,
  PURCHASE_DISCOVERY_ORDER_SKIPPED: orders,
  PURCHASE_RECONCILIATION_UNAVAILABLE: orders,
  PURCHASE_PAYLOAD_CLEANUP_UNAVAILABLE: oldData,
  ORDER_FILE_RELEASE_UNAVAILABLE: oldData,
  ARTWORK_CLEANUP_UNAVAILABLE: oldData,
  ARTWORK_CLEANUP_NEEDS_REVIEW: oldData,
  MERCHANT_PREVIEW_CLEANUP_UNAVAILABLE: oldData,
  BUYER_PAYLOAD_CLEANUP_UNAVAILABLE: oldData,
  OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE: oldData,
  SIGNING_KEY_DESTRUCTION_UNAVAILABLE: oldData,
  WAITING_METHOD_PRICES_UNAVAILABLE: {
    title: 'A new price isn’t live',
    what: 'A store changed a price. Shoppers still see the old one.',
  },
  ANALYTICS_DELETION_UNAVAILABLE: {
    title: 'Statistics of a store not deleted',
    what: 'The store’s data is deleted here, but not yet at PostHog. Insignia tries again by itself.',
    state: 'bad',
    todo: `Check Insignia’s key in PostHog. If it works: ${COPY_REPORT}`,
    next: 'Check the key in PostHog',
  },
  VISITOR_DELETION_UNAVAILABLE: {
    title: 'Statistics of a website visitor not deleted',
    what: 'Someone withdrew their yes to cookies, but their data is still at PostHog. Insignia tries again by itself.',
    state: 'bad',
    todo: `Check Insignia’s key in PostHog. If it works: ${COPY_REPORT}`,
    next: 'Check the key in PostHog',
  },
  DESIGNER_DAYS_UNAVAILABLE: {
    title: 'Statistics of the Designer aren’t sent',
    what: 'Some days are missing in our numbers.',
  },
  PRODUCT_PRESENCE_UNAVAILABLE: {
    title: 'Deleted products can’t be checked',
    what: 'A product deleted in Shopify may still show in Insignia.',
  },
  LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE: {
    title: 'Old product settings weren’t removed',
    what: 'A copied product may still have settings of the original.',
  },
  PUBLIC_CONFIG_DRIFT: keys,
  QueueRuntimeError: background,
  UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE: deletion,
  CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE: deletion,
  CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE: deletion,
  SHOP_PRIVACY_FINALIZATION_UNAVAILABLE: deletion,
  SHOP_PRIVACY_DEPENDENCY_PENDING: deletion,
  ShopPrivacyAuthorityRequired: deletion,
  UNINSTALL_ENROLLMENT_UNAVAILABLE: uninstall,
  ARTWORK_FILE_FAILED: {
    title: 'An artwork file couldn’t be checked',
    what: 'The shopper may have to send it again.',
  },
  ARTWORK_RUNNER_UNAVAILABLE: artworkCheck,
  ARTWORK_RUNNER_ABORTED: artworkCheck,
  ARTWORK_RUNNER_DEADLINE: artworkCheck,
  LIFECYCLE_CREDENTIAL_MISSING: refused,
  LIFECYCLE_CREDENTIAL_REAUTH_REQUIRED: refused,
  LIFECYCLE_INSTALLATION_INACTIVE: refused,
  EADDRINUSE: start,
  EADDRNOTAVAIL: start,
  EACCES: start,
  LISTEN_FAILED: start,
};
const EVENTS = {
  admin_request_failed: {
    title: 'Error on a page for stores',
    what: 'A store tried something and it failed.',
  },
  buyer_request_failed: {
    title: 'Error for a shopper',
    what: 'A shopper used the Designer or sent artwork, and it failed.',
  },
  system_request_failed: { title: 'Error on our server', what: 'The server couldn’t answer.' },
  customer_artwork_notification: CLASSES.CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE,
  worker_start_failed: start,
  worker_queue_fault: background,
  worker_queue_fault_exit: background,
  webhook_process_failed: message,
  refresh_process_failed: access,
  queue_job_rejected: { title: 'Background work failed', what: 'A regular task didn’t finish.' },
  offline_credential_reauth_required: refused,
  offline_credential_refresh_refused_fleet: {
    title: 'Shopify refuses Insignia at every store',
    what: 'No store’s access can be renewed.',
    state: 'bad',
    todo: `Check the app in the Partner Dashboard. If it’s fine there: ${COPY_REPORT}`,
    next: 'Check the app at Shopify',
  },
  offline_credential_refresh_unpersisted: {
    title: 'New access to a store wasn’t saved',
    what: 'The connection with this store may get lost.',
  },
  designer_day_stuck: {
    title: 'Shoppers get stuck in the Designer',
    what: 'At one store, many shoppers opened the Designer in one day and nothing reached the cart, or it didn’t open.',
    state: 'bad',
    todo: 'Open a product of that store and add a design to the cart. If that fails: copy the report and send it to the developer.',
    next: 'Try the Designer at that store',
  },
  web_listen_failed: start,
  public_config_drift: keys,
} satisfies Partial<Record<RuntimeEvent, Story>>;
/** Only these can be logged as an error, so that each has words. */
export type ErrorEvent = keyof typeof EVENTS;

const CRASHES: Record<string, Story> = {
  designer: { title: 'Crash in the Designer', what: 'The page stopped working for a shopper.' },
  admin: { title: 'Crash on a page for stores', what: 'The page stopped working for a store.' },
  site: { title: 'Crash on our website', what: 'A part of the page stopped working for a visitor.' },
  server: { title: 'Crash on our server', what: 'It starts again by itself.' },
  worker: { title: 'Crash in the background', what: 'Background work stopped. It starts again by itself.' },
};
const UNKNOWN: Story = { title: 'Error in Insignia', what: 'Our own code failed.' };
const PAGE: Story = { title: 'Crash on a page of Insignia', what: 'A page stopped working.' };
const SUBSCRIPTIONS: Story = {
  title: 'Insignia can’t see what stores pay',
  what: 'Shopify refuses our key, so plans can’t be checked.',
  state: 'bad',
  todo: `Check Insignia’s API client in the Partner Dashboard: it must exist and may manage apps. If it’s fine: ${COPY_REPORT}`,
  next: 'Check the key at Shopify',
};

const NO_ANSWER = new Set([
  'throttled',
  'timeout',
  'network',
  'network_or_timeout',
  'not_dispatched',
  'rate_limited',
  'refresh_network_or_timeout',
  'refresh_rate_limited',
  'refresh_server_failure',
  'http_429',
  'http_5xx',
  'internal_server_error',
  'shopify_admin.unavailable',
]);
const REFUSED = new Set([
  'access_denied',
  'unauthorized',
  'forbidden',
  'reauth_required',
  'credential_unavailable',
  'credential_missing',
  'credential_inactive',
  'http_401',
  'http_403',
  'credential.inactive',
  'credential.missing',
  'credential.expired',
  'refresh_terminal_invalid_refresh',
  'refresh_terminal_refused',
  'refresh_token_expired',
  'forced_refresh_rejected',
]);
/** Node's and PostgreSQL's codes for a connection that was lost. */
const DISCONNECTED = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|57P0[123]|0800[0136])$/;
/** The problems of a store that the dashboard finds in the database. */
const IN_DATABASE = new Set([
  'PURCHASE_DISCOVERY_ORDER_SKIPPED',
  'WebhookQueueExhausted',
  'ShopPrivacyAuthorityRequired',
  'ARTWORK_CLEANUP_NEEDS_REVIEW',
]);
const IN_DATABASE_WHEN_SILENT = new Set([
  'PURCHASE_DISCOVERY_UNAVAILABLE',
  'PURCHASE_RECONCILIATION_UNAVAILABLE',
  'ProcessingError',
]);

export type ErrorFacts = { event: string; surface: string | null; codes: string[]; place: string | null };
/** Reads what `error-report.ts` wrote. Older errors have no surface and no place. */
export function readErrorValue(value: string): ErrorFacts {
  const at = value.indexOf(' at ');
  const [event = '', ...codes] = (at < 0 ? value : value.slice(0, at)).split(' ').filter(Boolean);
  const surface = codes[0] !== undefined && Object.hasOwn(CRASHES, codes[0]) ? (codes.shift() as string) : null;
  return { event, surface, codes, place: at < 0 ? null : value.slice(at + 4) };
}

export type ErrorWords = ErrorFacts & {
  state: ErrorState;
  title: string;
  what: string;
  todo: string;
  /** The same, short enough for a list. */
  next: string;
  /** What didn't work while something else gave no answer. */
  during: string | null;
  /** The dashboard already shows it from the database. */
  inDatabase: boolean;
};

const lookup = <T>(from: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(from, key) ? from[key] : undefined;

/** Shopify's status in the worker. In web it is our own answer. */
const shopifyStatus = ({ event, codes }: ErrorFacts): number =>
  event === 'queue_job_rejected' || event === 'webhook_process_failed'
    ? Number(codes.find((code) => /^[45]\d\d$/.test(code)) ?? 0)
    : 0;

function noAnswer(name: string, facts: ErrorFacts, kinds: string[]): [string, string] | null {
  const status = shopifyStatus(facts);
  const lasting = status >= 400 && status < 500 && status !== 429;
  if (name === 'ArtworkStorageError' && facts.codes.includes('UNAVAILABLE'))
    return ['The storage for files', 'cloudflarestatus.com'];
  if (kinds.some((kind) => NO_ANSWER.has(kind))) return ['Shopify', 'shopifystatus.com'];
  if (!lasting && kinds.includes('provider_unavailable')) return ['Shopify', 'shopifystatus.com'];
  if (!lasting && status && (kinds.includes('http_error') || kinds.includes('provider_order_error')))
    return ['Shopify', 'shopifystatus.com'];
  return null;
}

/** An error's name and description in PostHog, in words for an owner. */
export function explainError(name: string, value: string): ErrorWords {
  const facts = readErrorValue(value);
  const { event, surface, codes } = facts;
  const tell = ({ title, what, state = 'bug', todo = COPY_REPORT, next = COPY_REPORT_SHORT }: Story): ErrorWords => ({
    ...facts,
    title,
    what,
    state,
    todo,
    next,
    during: null,
    inDatabase: false,
  });
  if (event === 'page_crashed' || event === 'process_crashed')
    return tell(surface ? (CRASHES[surface] ?? UNKNOWN) : event === 'page_crashed' ? PAGE : UNKNOWN);

  const kinds = codes.flatMap((code) => {
    const kind = code.toLowerCase();
    return [kind, kind.slice(kind.indexOf('.') + 1)];
  });
  if (event === 'offline_credential_refresh_refused_fleet' || kinds.some((kind) => kind.endsWith('_fleet')))
    return tell(EVENTS.offline_credential_refresh_refused_fleet);
  if (kinds.includes('auth_or_permission')) return tell(SUBSCRIPTIONS);

  const base = lookup(CLASSES, name) ?? lookup<Story>(EVENTS, event) ?? UNKNOWN;
  const silent = noAnswer(name, facts, kinds);
  if (silent) {
    const [who, status] = silent;
    return {
      ...tell({
        title: `${who} didn’t answer`,
        what: 'Insignia tries again by itself.',
        state: 'wait',
        todo: `Nothing. If it keeps coming back, check ${status}.`,
        next: 'Nothing to do',
      }),
      during: base.title,
      inDatabase: IN_DATABASE_WHEN_SILENT.has(name),
    };
  }
  if (codes.some((code) => DISCONNECTED.test(code)))
    return {
      ...tell({
        title: 'Insignia lost a connection',
        what: 'Parts of Insignia couldn’t reach each other. Normal during an update.',
        state: 'wait',
        todo: `Nothing. If it keeps coming back: ${COPY_REPORT}`,
        next: 'Nothing to do',
      }),
      during: base.title,
    };
  const stop = lookup<Story>(STORE_STOP_WORDS, String(shopifyStatus(facts)));
  if (stop)
    return {
      ...tell({ state: 'wait', next: 'Nothing to do', ...stop }),
      during: base.title,
      inDatabase: IN_DATABASE_WHEN_SILENT.has(name),
    };
  if (kinds.some((kind) => REFUSED.has(kind)) || shopifyStatus(facts) === 401)
    return { ...tell(refused), during: base.title, inDatabase: kinds.includes('reauth_required') };
  return {
    ...tell(base),
    inDatabase: IN_DATABASE.has(name) || event === 'offline_credential_reauth_required',
  };
}
