import { createHmac } from 'node:crypto';
import {
  type DesignerCount,
  type SiteEvent,
  type SiteEventContext,
  type SiteEventName,
  type SwitchableFeature,
  type UsageEvent,
  type UsageEventName,
  UsageEventSchema,
  type UsagePlan,
  type UsageProperties,
} from '@insignia/contracts';
import type { PostHog, PostHogOptions } from 'posthog-node';
import {
  createErrorLimit,
  type ErrorReport,
  exceptionProperties,
  loggedErrorReport,
  processCrashReport,
} from './error-report.js';
import type { RuntimeEvent, RuntimeLogDetails } from './events.js';
import { onLoggedError } from './logged-errors.js';

/** Our own IDs. They stay here: PostHog gets the store's analytics ID and a hash made with its secret. */
export type UsageSubject = { shopId: string; staffId?: string | undefined };
export type TrackUsage = <Name extends UsageEventName>(
  subject: UsageSubject,
  name: Name,
  properties: UsageProperties<Name>,
  /** `once` names the fact, so a second report of it is dropped. `at`: when it happened, if not now. */
  options?: { once?: string; at?: Date },
) => void;
export interface UsageTracking {
  /** False: nothing is sent, so work that only serves an event can be skipped. */
  enabled: boolean;
  /** Returns at once and never throws. */
  track: TrackUsage;
  /** Logs that a page sent this event with something in it that we don't know. */
  refused(name: UsageEventName | SiteEventName): void;
  /** Shows that events reach PostHog: the alert Worker warns when it hears none for 6 hours. About no store. */
  pulse(): void;
  /** Adds one report of a shopper's page (`designerCounts`) to the store's day. The worker sends the totals. */
  countDesigner(shopDomain: string, counts: readonly DesignerCount[]): void;
  /** Sends an event of the marketing site. It belongs to nobody: no visitor, no store. */
  trackSite(event: SiteEvent, context: SiteEventContext): void;
  /** Sends an error to PostHog's error tracking, each once an hour per store, with how often it was held
   * back since. `complete` may take work, so it runs only for a report that is sent, one at a time. */
  reportError(report: ErrorReport, complete?: () => Promise<ErrorReport>): void;
  /** Sends what is left, for at most this long. */
  stop(timeoutMs: number): Promise<void>;
}
type UsageIdentity = {
  analyticsId: string;
  secret: Buffer;
  plan: UsagePlan | null;
  testStore: boolean;
  /** Null when that isn't known. */
  features: readonly string[] | null;
};
export interface UsageStore {
  /** Null once the store's data is erased, or while the store has usage statistics off. */
  identity(shopId: string): Promise<UsageIdentity | null>;
  shopId(shopDomain: string): Promise<string | null>;
  /** The store of a webhook, once that is known. */
  inboxShopId(inboxId: string): Promise<string | null>;
  countDesigner(shopDomain: string, counts: readonly DesignerCount[]): Promise<void>;
}

const FEATURE_PROPERTIES: Record<SwitchableFeature, string> = {
  'm5.logo-later': 'feature_artwork_after_checkout',
  'm5.copy-setup': 'feature_copy_setup',
  'm5.production-tools': 'feature_production_tools',
};
const EU_HOST = 'https://eu.i.posthog.com';
const MAX_WAITING = 200;
const MAX_REMEMBERED = 1000;
const LOSS_LOG_MS = 60 * 60_000;

export const usageTrackingOff: UsageTracking = {
  enabled: false,
  track: () => {},
  refused: () => {},
  countDesigner: () => {},
  trackSite: () => {},
  pulse: () => {},
  reportError: () => {},
  stop: async () => {},
};

/** Throws on a host that isn't a plain https origin, so that no event goes elsewhere. */
export function posthogHost(env: NodeJS.ProcessEnv): string {
  const url = new URL(env.POSTHOG_HOST || EU_HOST);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error('POSTHOG_HOST is not an origin');
  return url.origin;
}

/** Usage events for PostHog (docs/architecture/usage-statistics.md). Without `POSTHOG_PROJECT_KEY` it does nothing. */
export function createUsageTracking(input: {
  env: NodeJS.ProcessEnv;
  store: () => UsageStore;
  logger: { warn(event: RuntimeEvent, details?: RuntimeLogDetails): void };
  fetch?: PostHogOptions['fetch'];
  now?: () => number;
}): UsageTracking {
  const { env, logger } = input;
  const projectKey = env.POSTHOG_PROJECT_KEY;
  if (!projectKey) return usageTrackingOff;
  const now = input.now ?? Date.now;

  let lost = 0;
  let loggedAt = Number.NEGATIVE_INFINITY;
  const report = () => {
    if (!lost) return;
    loggedAt = now();
    try {
      logger.warn('usage_events_failed', { count: lost });
    } catch {}
    lost = 0;
  };
  const lose = () => {
    lost++;
    if (now() - loggedAt >= LOSS_LOG_MS) report();
  };

  let host: string;
  try {
    host = posthogHost(env);
  } catch {
    lose();
    return usageTrackingOff;
  }
  const version = env.INSIGNIA_COMMIT ?? '';
  const context = {
    environment: env.APP_URL?.replace(/\/$/, '') === 'https://app.insigniacustomizer.com' ? 'production' : 'other',
    app_version: /^[A-Za-z0-9._-]{1,64}$/.test(version) ? version : 'unknown',
  };

  let client: Promise<PostHog> | undefined;
  const open = () =>
    (client ??= import('posthog-node').then(({ PostHog }) => {
      const created = new PostHog(projectKey, {
        host,
        flushInterval: 10_000,
        maxQueueSize: 1000,
        disableGeoip: true,
        ...(input.fetch ? { fetch: input.fetch } : {}),
      });
      created.on('error', lose);
      return created;
    }));

  let store: UsageStore | undefined;
  const about = ({ analyticsId, plan, testStore, features }: UsageIdentity) => ({
    properties: {
      store: analyticsId,
      is_test_store: testStore,
      ...(plan ? { plan } : {}),
      ...(features &&
        Object.fromEntries(
          Object.entries(FEATURE_PROPERTIES).map(([feature, property]) => [property, features.includes(feature)]),
        )),
      // The worker finds the persons of an erased store by it.
      $set: { store: analyticsId },
    },
    groups: { store: analyticsId },
  });
  const storePerson = ({ analyticsId }: UsageIdentity) => `${analyticsId}:store`;
  const errors = createErrorLimit();
  async function sendError(
    report: ErrorReport,
    repeats: number,
    timestamp: Date,
    complete?: () => Promise<ErrorReport>,
  ) {
    let identity: UsageIdentity | null = null;
    let { shopId } = report;
    if (!shopId && report.shopDomain) {
      store ??= input.store();
      shopId = (await store.shopId(report.shopDomain)) ?? undefined;
      if (!shopId) return;
    }
    if (!shopId && report.inboxId) {
      store ??= input.store();
      shopId = (await store.inboxShopId(report.inboxId)) ?? undefined;
    }
    if (shopId) {
      store ??= input.store();
      identity = await store.identity(shopId);
      if (!identity) return errors.forget(report);
    }
    const properties = {
      ...exceptionProperties(complete ? await complete() : report),
      ...(repeats > 0 && { repeats }),
      ...context,
    };
    (await open()).capture({
      event: '$exception',
      timestamp,
      ...(identity
        ? {
            distinctId: storePerson(identity),
            ...about(identity),
            properties: { ...properties, ...about(identity).properties },
          }
        : { distinctId: `insignia:${report.surface}`, properties, options: { process_person_profile: false } }),
    });
  }
  const remembered = new Set<string>();
  async function send(subject: UsageSubject, event: UsageEvent, timestamp: Date, once?: string) {
    store ??= input.store();
    const identity = await store.identity(subject.shopId);
    if (!identity) return;
    const { analyticsId, secret } = identity;
    const hash = (kind: string, value: string) => createHmac('sha256', secret).update(`${kind}:${value}`).digest('hex');
    let uuid: string | undefined;
    if (once !== undefined) {
      const digest = hash(`once:${event.name}`, once);
      uuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      if (remembered.has(uuid)) return;
      remembered.add(uuid);
      if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.values().next().value!);
    }
    (await open()).capture({
      ...about(identity),
      distinctId:
        subject.staffId === undefined ? storePerson(identity) : `${analyticsId}:${hash('staff', subject.staffId)}`,
      event: event.name,
      properties: { ...event.properties, ...context, ...about(identity).properties },
      timestamp,
      ...(uuid ? { uuid } : {}),
    });
  }

  // One after another, so tracking holds at most one database connection.
  let last = Promise.resolve();
  let waiting = 0;
  let stopped = false;
  const later = (work: () => Promise<void>) => {
    if (stopped || waiting >= MAX_WAITING) return lose();
    waiting++;
    last = last
      .then(work)
      .catch(lose)
      .finally(() => {
        waiting--;
      });
  };

  const track: TrackUsage = (subject, name, properties, options) => {
    const event = UsageEventSchema.safeParse({ name, properties });
    if (!event.success) return lose();
    const timestamp = options?.at ?? new Date(now());
    later(() => send(subject, event.data, timestamp, options?.once));
  };
  /** Of nobody. Not behind the store events that wait for the database. */
  const sendAnonymous = (event: string, distinctId: string, properties: Record<string, unknown>) => {
    if (stopped) return;
    open()
      .then((posthog) =>
        posthog.capture({
          event,
          distinctId,
          properties: { ...properties, ...context },
          options: { process_person_profile: false },
        }),
      )
      .catch(lose);
  };
  const refusedAt = new Map<string, number>();
  return {
    enabled: true,
    track,
    refused(name) {
      if (now() - (refusedAt.get(name) ?? Number.NEGATIVE_INFINITY) < LOSS_LOG_MS) return;
      refusedAt.set(name, now());
      try {
        logger.warn('usage_event_refused', { usageEvent: name });
      } catch {}
    },
    countDesigner(shopDomain, counts) {
      later(async () => {
        store ??= input.store();
        await store.countDesigner(shopDomain, counts);
      });
    },
    trackSite({ name, properties }, { country, ...about }) {
      sendAnonymous(name, 'insignia:site', { ...properties, ...about, ...(country && { country }) });
    },
    pulse: () => sendAnonymous('statistics_pulse', 'insignia:worker', {}),
    reportError(report, complete) {
      const timestamp = new Date(now());
      const admitted = errors.admit(report, timestamp.getTime());
      if (admitted) later(() => sendError(report, admitted.repeats, timestamp, complete));
    },
    async stop(timeoutMs) {
      stopped = true;
      const deadline = now() + timeoutMs;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, 'late');
      });
      const finish = async () => {
        await last;
        await (await client)?.shutdown(Math.max(1, deadline - now()));
      };
      try {
        if ((await Promise.race([finish(), late])) === 'late') lose();
      } catch {
        lose();
      } finally {
        clearTimeout(timer);
        report();
      }
    },
  };
}

const CRASH_REPORT_MS = 1000;

/**
 * Reports each error that this process logs, and its own crash. A crash is reported first, for at most a second, and
 * then ends the process as it always did.
 */
export function reportProcessErrors(usage: UsageTracking, surface: 'server' | 'worker'): void {
  if (!usage.enabled) return;
  onLoggedError((event, details) => usage.reportError(loggedErrorReport(surface, event, details)));
  process.once('uncaughtException', (error) => {
    // This listener is gone by now, so throwing again has the default effect. So has a second crash meanwhile.
    const crash = () =>
      setImmediate(() => {
        throw error;
      });
    try {
      usage.reportError(processCrashReport(surface, error));
    } catch {}
    usage.stop(CRASH_REPORT_MS).then(crash, crash);
  });
}
