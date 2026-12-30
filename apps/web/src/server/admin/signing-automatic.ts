import assert from 'node:assert/strict';
import type { AdminActor } from './contracts.js';
import {
  hash,
  provisionSigningKey,
  qualifySigningProvisionPlan,
  type SigningProvisionJournal,
  type SigningProvisionPlan,
  type SigningProvisionPorts,
  type SigningProvisionResult,
} from './signing-provision.ts';

/** Signing keys do not expire routinely. */
export const NON_EXPIRING_LAST_DAY = 0x7fffffff;

export type AutomaticSigningState =
  'READY' | 'PROVISIONED' | 'STOPPED' | 'STAFF_REFUSED' | 'OWNER_ACTION_REQUIRED' | 'SESSION_REQUIRED';

/**
 * The durable truth is the key row and published config: a stopped run leaves at most a pending
 * key, which the next run resumes.
 */
function memorySigningJournal(plan: SigningProvisionPlan): SigningProvisionJournal & {
  entries: readonly string[];
  result(): SigningProvisionResult | null;
} {
  const entries: string[] = [];
  const reserved = new Set<string>();
  let finished: SigningProvisionResult | null = null;
  return {
    planSha256: hash(qualifySigningProvisionPlan(plan)),
    entries,
    async reserve(operation) {
      assert.ok(!reserved.has(operation));
      reserved.add(operation);
      entries.push(operation);
      return { durable: true, operation };
    },
    async settle(operation, outcome) {
      assert.ok(reserved.has(operation));
      entries.push(`${operation}:${outcome}`);
    },
    async record(name) {
      entries.push(`record:${name}`);
    },
    async finish(result) {
      finished = result;
    },
    result: () => finished,
  };
}

/**
 * Only a store that never had a key gets one. An expired, revoked, retired or rotating key stays
 * an owner operation.
 */
export function createAutomaticSigningProvision(
  ports: Omit<SigningProvisionPorts, 'journal'>,
  options: {
    onStopped?(stage: string): void;
  } = {},
) {
  const running = new Map<string, Promise<AutomaticSigningState>>();
  function stopped<S extends AutomaticSigningState>(state: S, stage: string): S {
    try {
      options.onStopped?.(`SIGNING_${stage}`);
    } catch {}
    return state;
  }
  async function assess(
    actor: AdminActor,
    ianaTimezone: string,
  ): Promise<AutomaticSigningState | { plan: SigningProvisionPlan }> {
    const scope = await ports.core.signingKeys.getActiveScope(actor.tenantShopId, actor.installationGeneration);
    if (!scope) return stopped('STOPPED', 'NO_ACTIVE_SCOPE');
    const rows = await ports.core.signingKeys.list(scope);
    const day = ports.app.localDay(ports.now(), ianaTimezone).ordinal;
    const active = rows.find((row) => row.state === 'active');
    if (active)
      return active.firstDay <= day && active.lastDay >= day + 2
        ? 'READY'
        : stopped('OWNER_ACTION_REQUIRED', 'ACTIVE_KEY_WINDOW');
    const [only] = rows;
    const resumable = rows.length === 1 && only?.state === 'pending' && only.lastDay === NON_EXPIRING_LAST_DAY;
    if (rows.length && !resumable) return stopped('OWNER_ACTION_REQUIRED', 'OWNER_KEYS');
    return {
      plan: qualifySigningProvisionPlan(
        resumable && only
          ? { keyId: only.id, firstDay: only.firstDay, lastDay: only.lastDay }
          : {
              keyId: 1,
              // A day of slack keeps the key valid if the staff member's and the store's calendars
              // differ.
              firstDay: Math.max(0, day - 1),
              lastDay: NON_EXPIRING_LAST_DAY,
            },
      ),
    };
  }
  async function run(actor: AdminActor, idToken: string, ianaTimezone: string): Promise<AutomaticSigningState> {
    const assessed = await assess(actor, ianaTimezone);
    if (typeof assessed === 'string') return assessed;
    const { plan } = assessed;
    const journal = memorySigningJournal(plan);
    let step = 'PLAN';
    const result = await provisionSigningKey(plan, idToken, {
      ...ports,
      journal,
      observeStep: (entered) => {
        step = entered;
      },
      identity: {
        async verify(token) {
          const verified = await ports.identity.verify(token);
          for (const field of ['shop', 'staffId', 'sessionId'] as const) assert.equal(verified[field], actor[field]);
          return verified;
        },
        exchangeOnline: (token, verified) => ports.identity.exchangeOnline(token, verified),
        async readInstallation(grant) {
          const observed = await ports.identity.readInstallation(grant);
          for (const field of ['shop', 'shopId', 'installationId'] as const)
            assert.equal(observed[field], actor[field]);
          return observed;
        },
      },
    });
    return result.classification === 'SIGNING_KEY_CONFIG_PROVISIONED'
      ? 'PROVISIONED'
      : stopped(step === 'STAFF_REFUSED' ? step : 'STOPPED', step);
  }
  return {
    ensure(actor: AdminActor, idToken: string | null, ianaTimezone: string): Promise<AutomaticSigningState> {
      assert.ok(actor.canRead && actor.canEdit, 'Signing action unavailable');
      assert.ok(
        idToken === null || (typeof idToken === 'string' && /^[^\s]{1,8192}$/.test(idToken)),
        'Signing action unavailable',
      );
      const key = `${actor.tenantShopId}:${actor.installationGeneration}`;
      let pending = running.get(key);
      if (!pending) {
        if (idToken === null)
          return assess(actor, ianaTimezone).then(
            (assessed) => (typeof assessed === 'string' ? assessed : 'SESSION_REQUIRED'),
            () => stopped('STOPPED', 'UNEXPECTED'),
          );
        // Any failure before or during provisioning is a refusal with no key, never a server error.
        pending = run(actor, idToken, ianaTimezone)
          .catch(() => stopped('STOPPED', 'UNEXPECTED'))
          .finally(() => running.delete(key));
        running.set(key, pending);
      }
      return pending;
    },
  };
}
