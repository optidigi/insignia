import type { StoreStopStatus } from '@insignia/contracts';
import type { RuntimeEvent } from './events.js';
import type { RuntimeErrorClass } from './worker.js';

/** `wait`: solves itself. `bad`: the owner or a store has to act. `bug`: our own code failed or our work is stuck. */
export type ErrorState = 'wait' | 'bad' | 'bug';
type Story = { title: string; what: string; state?: ErrorState; todo?: string; next?: string };

export const COPY_REPORT = 'Copy the report and give it to whoever fixes Insignia.';
export const COPY_REPORT_SHORT = 'Copy the report';

const orders = {
  title: 'New orders can’t be processed',
  what: 'Our work for new orders fails. Orders appear late in Insignia, none get lost.',
};
const uninstall = {
  title: 'An uninstall may be missed',
  what: 'Insignia can’t be sure that Shopify tells it when a store takes the app off.',
};
const oldData = {
  title: 'Deleting old data is stuck',
  what: 'Data that has passed its date is still stored. Stores and shoppers don’t notice.',
};
const deletion = {
  title: 'A deletion request is stuck',
  what: 'Shopify asked us to delete data, and that isn’t done yet. Shopify gives us 30 days.',
};
const message = {
  title: 'A message from Shopify wasn’t processed',
  what: 'Our work for the message failed or came too late.',
};
const access = {
  title: 'Access to a store wasn’t renewed',
  what: 'Insignia can’t read orders or change products there until it is.',
};
const refused = {
  title: 'Insignia lost access to a store',
  what: 'Shopify no longer accepts our access to this store, or a permission is missing.',
  state: 'bad',
  todo: `Look for a store with a lost connection and ask it to open Insignia once. If there is none: ${COPY_REPORT}`,
  next: 'Ask the store to open Insignia',
} as const;
const severalStores = `If several stores show this at once, Shopify may refuse Insignia itself: ${COPY_REPORT}`;
const goesOn = 'Nothing. Insignia keeps looking, and goes on by itself once';
/**
 * The store itself is out of use, by the status of Shopify's answer. The dashboard has the same words. A 403 can also be
 * about our access, so it doesn't solve itself.
 */
export const STORE_STOP_WORDS: Record<StoreStopStatus, Story & { todo: string }> = {
  402: {
    title: 'This store is frozen by Shopify',
    what: 'The store has an unpaid bill at Shopify. Until it pays, Insignia can’t read orders or change products there.',
    todo: `${goesOn} the store has paid Shopify.`,
  },
  403: {
    title: 'This store may be blocked by Shopify',
    what: 'Shopify refuses Insignia at this store. Either Shopify closed the store for fraud, or it no longer accepts our access, or a permission is missing. Insignia can’t read orders or change products there.',
    state: 'bad',
    todo: `Ask the store to open Insignia once. ${severalStores}`,
    next: refused.next,
  },
  404: {
    title: 'This store doesn’t answer; it may be closed',
    what: 'Shopify finds no store at this address, so Insignia can’t read orders or change products there.',
    todo: `${goesOn} the store is back. ${severalStores}`,
  },
  423: {
    title: 'This store is locked by Shopify',
    what: 'Shopify does this when something is wrong with the store’s account, or when its limit for requests was passed too often. Insignia can’t read orders or change products there.',
    todo: `${goesOn} Shopify opens the store again.`,
  },
};
const background = {
  title: 'Work in the background stopped',
  what: 'New orders and messages wait until it runs again. It starts again by itself.',
};
const start = {
  title: 'Insignia couldn’t start',
  what: 'A part of Insignia stopped while it started, so it doesn’t work.',
};
const keys = {
  title: 'Keys in the shops and on the server differ',
  what: 'Shopify could refuse customized products at the checkout.',
};
const artworkCheck = {
  title: 'Artwork can’t be checked',
  what: 'Files of shoppers wait, so they can’t finish their design.',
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
    what: 'A store changed the price of a method, and shoppers still see the old one.',
  },
  ANALYTICS_DELETION_UNAVAILABLE: {
    title: 'PostHog didn’t delete a store',
    what: 'A store’s data was erased here, but not yet in our statistics at PostHog. It is tried again.',
    state: 'bad',
    todo: `Check in PostHog that the key of Insignia still works. If it does: ${COPY_REPORT}`,
    next: 'Check the key in PostHog',
  },
  DESIGNER_DAYS_UNAVAILABLE: {
    title: 'Statistics of the Designer aren’t sent',
    what: 'Our numbers miss some days. Stores and shoppers don’t notice.',
  },
  PRODUCT_PRESENCE_UNAVAILABLE: {
    title: 'Deleted products can’t be checked',
    what: 'A product that a store deleted in Shopify may still show in Insignia.',
  },
  LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE: {
    title: 'Old product settings weren’t removed',
    what: 'A copied product may still carry settings of the product it was copied from.',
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
    what: 'Our check of one file failed. The shopper may have to send it again.',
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
    title: 'Something failed in the merchant pages',
    what: 'A store asked Insignia for something, and our server couldn’t do it.',
  },
  buyer_request_failed: {
    title: 'Something failed for a shopper',
    what: 'A shopper used the Designer or sent artwork, and our server couldn’t do it.',
  },
  system_request_failed: { title: 'Something failed on our server', what: 'Our server couldn’t answer a request.' },
  customer_artwork_notification: CLASSES.CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE,
  worker_start_failed: start,
  worker_queue_fault: background,
  worker_queue_fault_exit: background,
  webhook_process_failed: message,
  refresh_process_failed: access,
  queue_job_rejected: { title: 'Work in the background failed', what: 'One of our regular tasks didn’t finish.' },
  offline_credential_reauth_required: refused,
  offline_credential_refresh_refused_fleet: {
    title: 'Shopify refuses Insignia at every store',
    what: 'Shopify doesn’t accept the app itself, so no store’s access can be renewed.',
    state: 'bad',
    todo: `Look in the Partner Dashboard whether something is wrong with the app. If all is well there: ${COPY_REPORT}`,
    next: 'Check the app at Shopify',
  },
  offline_credential_refresh_unpersisted: {
    title: 'New access to a store wasn’t saved',
    what: 'The connection with this store may get lost soon.',
  },
  web_listen_failed: start,
  public_config_drift: keys,
} satisfies Partial<Record<RuntimeEvent, Story>>;
/** Only these can be logged as an error, so that each has words. */
export type ErrorEvent = keyof typeof EVENTS;

const CRASHES: Record<string, Story> = {
  designer: { title: 'Crash in the Designer', what: 'Our code stopped on a page that shoppers use.' },
  admin: { title: 'Crash in the merchant pages', what: 'Our code stopped on a page that stores use.' },
  server: { title: 'Crash on our server', what: 'Our server stopped. It starts again by itself.' },
  worker: { title: 'Crash in the background', what: 'Our work in the background stopped. It starts again by itself.' },
};
const UNKNOWN: Story = { title: 'Something failed in Insignia', what: 'Our own code failed.' };
const PAGE: Story = { title: 'Crash on a page of Insignia', what: 'Our code stopped on a page.' };
const SUBSCRIPTIONS: Story = {
  title: 'Insignia can’t see what stores pay',
  what: 'Shopify refuses our key for subscriptions, so plans can’t be checked.',
  state: 'bad',
  todo: `Look in the Partner Dashboard whether Insignia’s API client still exists and may manage apps. If so: ${COPY_REPORT}`,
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
        what: `Insignia needed ${who === 'Shopify' ? who : 'it'} and got no answer.`,
        state: 'wait',
        todo: `Nothing. A next try usually works. If it keeps coming back, look at ${status}.`,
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
        what: 'A part of Insignia couldn’t reach another one. This also happens during a release.',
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
