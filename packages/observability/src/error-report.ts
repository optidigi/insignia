import { createHash } from 'node:crypto';
import type { BrowserError } from '@insignia/contracts';
import type { ErrorEvent } from './error-words.js';
import { describeUnexpectedError, type ErrorStore } from './errors.js';

/** `designer`: a shopper's page. `site`: our website. */
type Surface = 'server' | 'worker' | 'admin' | 'designer' | 'site';
export type ErrorPlace = {
  file: string;
  line: number;
  column?: number | undefined;
  /** In a merchant page: the line of source itself, because the built file has no names. */
  function?: string | undefined;
};
/** An error as PostHog may know it: fixed codes and a place in our code. Never a message, an address or an ID. */
export type ErrorReport = {
  surface: Surface;
  type: string;
  /** The event, the surface, what else is known in fixed codes, and the place: `error-words.ts` reads it again. */
  value: string;
  /** The same for each occurrence of one fault. Also in a later build, except for a crash of the Designer: its place is
   * in a built file, so each storefront release gives a new one. */
  fingerprint: string;
  place?: ErrorPlace | undefined;
  crashed: boolean;
  release?: string | undefined;
  /** This stays here. It leads to the store's analytics ID, through its order or uninstall message if need be. */
  inboxId?: string | undefined;
} & ErrorStore;

/** Of a log line, only these fields. Its IDs stay out. */
const CODES = ['errorCode', 'failureKind', 'providerCode', 'errorKind', 'providerKind', 'refusalReason'] as const;
const CONTEXT = [
  'adminRoute',
  'systemRoute',
  'buyerStage',
  'proposalStage',
  'unpersistedStage',
  'databasePool',
  'httpStatus',
] as const;

/** A build gives a file another hash. */
const stableFile = (file: string) => file.replace(/[._-][\w-]{8}(?=\.m?js$)/, '');
const fingerprint = (...parts: (string | undefined)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
/** Without the line, which moves with every change above it. Without a function the context has to tell faults apart. */
const stablePlace = (place: ErrorPlace | undefined, context = '') =>
  place ? `${stableFile(place.file)} ${place.function ?? context}` : context;

function sitePlace(site: unknown, name: unknown): ErrorPlace | undefined {
  const [, file, line] = (typeof site === 'string' && /^(.+):(\d+)$/.exec(site)) || [];
  return file ? { file, line: Number(line), ...(typeof name === 'string' ? { function: name } : {}) } : undefined;
}

/** Within what the alert Worker accepts. Only a name of ours follows the line, never the source of a merchant page. */
function errorValue(event: string, surface: Surface, codes: unknown[], place?: ErrorPlace): string {
  const where = place && ['at', stableFile(place.file).split('/').at(-1), place.line, place.function];
  return [event, surface, ...codes, ...(where ?? [])]
    .filter(Boolean)
    .map((part) => String(part).replace(/[^\w.-]/g, '-'))
    .join(' ')
    .slice(0, 255)
    .trimEnd();
}

/** `details` are those of the log line, already checked against their lists. */
export function loggedErrorReport(
  surface: Surface,
  event: ErrorEvent,
  details: Readonly<Record<string, unknown>>,
): ErrorReport {
  const pick = (keys: readonly string[]) => keys.flatMap((key) => (details[key] === undefined ? [] : [details[key]]));
  const type = String(details.errorClass ?? event);
  const place = sitePlace(details.errorSite, details.errorFunction);
  const codes = pick(CODES);
  const context = pick(CONTEXT);
  return {
    surface,
    type,
    value: errorValue(event, surface, [...codes, ...context], place),
    // One fault can show on many routes; its function tells it apart better.
    fingerprint: fingerprint(surface, event, type, codes.join(' '), stablePlace(place, context.join(' '))),
    place,
    crashed: false,
    ...(typeof details.inboxId === 'string' ? { inboxId: details.inboxId } : {}),
    ...(details.store as ErrorStore | undefined),
    ...(typeof details.shopId === 'string' ? { shopId: details.shopId } : {}),
  };
}

export function processCrashReport(surface: Surface, error: unknown): ErrorReport {
  const { errorClass, errorCode, errorSite, errorFunction } = describeUnexpectedError(error);
  const place = sitePlace(errorSite, errorFunction);
  return {
    surface,
    type: errorClass,
    value: errorValue('process_crashed', surface, [errorCode], place),
    fingerprint: fingerprint(surface, 'process_crashed', errorClass, errorCode, stablePlace(place)),
    place,
    crashed: true,
  };
}

/** `source`: the place in our source, where it could be found. */
export function browserErrorReport(
  surface: Surface,
  { type, file, line, column, release }: BrowserError,
  store: Pick<ErrorReport, 'shopId' | 'shopDomain'>,
  source?: ErrorPlace | null,
): ErrorReport {
  const { function: _source, ...place } = source ?? { file, line, column };
  // Anyone can make up a crash of our website, and each place would be another error in the owners' list.
  const where = surface === 'site' ? '' : source ? stablePlace(source) : `${file} ${line} ${column}`;
  return {
    surface,
    type,
    value: errorValue('page_crashed', surface, [], place),
    fingerprint: fingerprint(surface, type, where),
    place: source ?? { file, line, column },
    crashed: true,
    release,
    ...store,
  };
}

const HOUR_MS = 60 * 60_000;
/** Different errors of one store. A forged report of a shopper's page can't make more than these. */
const PER_STORE = 10;
const PER_SURFACE = 100;

/** Each error once an hour per store, so that an outage makes no flood. */
export function createErrorLimit() {
  let hour = 0;
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  return ({ surface, fingerprint, shopId, shopDomain }: ErrorReport, now: number): boolean => {
    const current = Math.floor(now / HOUR_MS);
    if (current !== hour) {
      hour = current;
      seen.clear();
      counts.clear();
    }
    const store = shopId ?? shopDomain;
    const key = `${fingerprint} ${store ?? ''}`;
    if (seen.has(key)) return false;
    const limits: [string, number][] = [
      [surface, PER_SURFACE],
      ...(store ? [[`${surface} ${store}`, PER_STORE] as [string, number]] : []),
    ];
    if (limits.some(([name, limit]) => (counts.get(name) ?? 0) >= limit)) return false;
    seen.add(key);
    for (const [name] of limits) counts.set(name, (counts.get(name) ?? 0) + 1);
    return true;
  };
}

/** The properties of PostHog's `$exception` event (posthog.com/docs/error-tracking/installation/manual). */
export function exceptionProperties({ surface, type, value, fingerprint, place, crashed, release }: ErrorReport) {
  return {
    $exception_list: [
      {
        type,
        value,
        mechanism: { type: 'generic', handled: !crashed, synthetic: false },
        ...(place
          ? {
              stacktrace: {
                type: 'raw',
                frames: [
                  {
                    platform: 'custom',
                    lang: 'javascript',
                    function: place.function ?? '?',
                    filename: place.file,
                    lineno: place.line,
                    ...(place.column === undefined ? {} : { colno: place.column }),
                    resolved: true,
                    in_app: true,
                  },
                ],
              },
            }
          : {}),
      },
    ],
    $exception_fingerprint: fingerprint,
    $exception_level: crashed ? 'fatal' : 'error',
    surface,
    ...(release ? { shopify_release: release } : {}),
  };
}
