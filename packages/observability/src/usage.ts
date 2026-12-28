import { createHmac } from 'node:crypto';
import {
  type DesignerReport,
  type UsageEvent,
  type UsageEventName,
  UsageEventSchema,
  type UsagePlan,
  type UsageProperties,
} from '@insignia/contracts';
import type { PostHog, PostHogOptions } from 'posthog-node';
import type { RuntimeEvent, RuntimeLogDetails } from './events.js';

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
  planSeen(shopId: string, plan: UsagePlan): void;
  /** Adds one report of a shopper's page to the store's day. The worker sends the totals. */
  countDesigner(shopDomain: string, code: DesignerReport): void;
  /** Sends what is left, for at most this long. */
  stop(timeoutMs: number): Promise<void>;
}
export interface UsageStore {
  /** Null once the store's data is erased, or while the store has usage statistics off. */
  identity(
    shopId: string,
  ): Promise<{ analyticsId: string; secret: Buffer; plan: UsagePlan | null; shopDomain: string } | null>;
  changePlan(shopId: string, plan: UsagePlan): Promise<UsagePlan | null>;
  countDesigner(shopDomain: string, code: DesignerReport): Promise<void>;
}

const EU_HOST = 'https://eu.i.posthog.com';
const MAX_WAITING = 200;
const MAX_REMEMBERED = 1000;
const LOSS_LOG_MS = 60 * 60_000;

export const usageTrackingOff: UsageTracking = {
  enabled: false,
  track: () => {},
  planSeen: () => {},
  countDesigner: () => {},
  stop: async () => {},
};

/** Throws on a host that isn't a plain https origin, so that no event goes elsewhere. */
export function posthogHost(env: NodeJS.ProcessEnv): string {
  const url = new URL(env.POSTHOG_HOST || EU_HOST);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error('POSTHOG_HOST is not an origin');
  return url.origin;
}

const APP_ORIGINS: Readonly<Record<string, string>> = {
  'https://app.insigniacustomizer.com': 'production',
  'https://app-staging.insigniacustomizer.com': 'staging',
};
const words = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);

/** Usage events for PostHog (specification §13.3). Without `POSTHOG_PROJECT_KEY` it does nothing. */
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
  const testShops = new Set(words(env.POSTHOG_TEST_SHOPS));
  const version = env.POSTHOG_APP_VERSION ?? '';
  const context = {
    environment: APP_ORIGINS[env.APP_URL?.replace(/\/$/, '') ?? ''] ?? 'other',
    app_version: /^[A-Za-z0-9._-]{1,64}$/.test(version) ? version : 'unknown',
  };

  let client: Promise<PostHog> | undefined;
  const open = () =>
    (client ??= import('posthog-node').then(({ PostHog }) => {
      const created = new PostHog(projectKey, {
        host,
        flushAt: 20,
        flushInterval: 10_000,
        maxQueueSize: 1000,
        requestTimeout: 5000,
        fetchRetryCount: 1,
        disableGeoip: true,
        ...(input.fetch ? { fetch: input.fetch } : {}),
      });
      created.on('error', lose);
      return created;
    }));

  let store: UsageStore | undefined;
  const remembered = new Set<string>();
  async function send(subject: UsageSubject, event: UsageEvent, timestamp: Date, once?: string) {
    store ??= input.store();
    const identity = await store.identity(subject.shopId);
    if (!identity) return;
    const { analyticsId, secret, plan } = identity;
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
      distinctId: `${analyticsId}:${subject.staffId === undefined ? 'store' : hash('staff', subject.staffId)}`,
      event: event.name,
      properties: {
        ...event.properties,
        ...context,
        store: analyticsId,
        is_test_store: testShops.has(identity.shopDomain),
        ...(plan ? { plan } : {}),
        // The worker finds the persons of an erased store by it.
        $set: { store: analyticsId },
      },
      groups: { store: analyticsId },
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
  return {
    enabled: true,
    track,
    planSeen(shopId, plan) {
      later(async () => {
        store ??= input.store();
        const identity = await store.identity(shopId);
        if (!identity || identity.plan === plan) return;
        const from = await store.changePlan(shopId, plan);
        if (from) await send({ shopId }, { name: 'plan_changed', properties: { from, to: plan } }, new Date(now()));
      });
    },
    countDesigner(shopDomain, code) {
      later(async () => {
        store ??= input.store();
        await store.countDesigner(shopDomain, code);
      });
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
