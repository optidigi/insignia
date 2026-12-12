import { createHash, createHmac } from 'node:crypto';
import type { CredentialUnavailableCause } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import { createUninstallSubscriptionClient, type UninstallSubscriptionGrant } from '@insignia/shopify';
import {
  credentialFailure,
  reportRejectedCredential,
  WorkerCredentialError,
  WorkerTargetFailure,
} from './failure-detail.js';

type Scope = {
  shopId: string;
  installationGeneration: string;
  externalInstallationId: string;
  providerShopId: string;
};

/** Automatic prospective enrollment. No failed API call establishes uninstall.
 * Capabilities must be excluded from proxy/request logs and never sent to UI. */
export function createAutomaticUninstallEnrollment(input: {
  core: Pick<DurableCore, 'uninstallLifecycle'>;
  appOrigin: string;
  appClientId: string;
  appSecret: string;
  client?: ReturnType<typeof createUninstallSubscriptionClient>;
}) {
  const origin = new URL(input.appOrigin).origin;
  const client = input.client ?? createUninstallSubscriptionClient({ expectedOrigin: origin });
  const pending = new Map<string, Promise<void>>();
  const enroll = async (grant: UninstallSubscriptionGrant, scope: Scope, repairs = 0): Promise<void> => {
    const repairVersion = await input.core.uninstallLifecycle.repairVersion(scope);
    const capability = createHmac('sha256', input.appSecret)
      .update(
        JSON.stringify([
          'insignia-uninstall-destination-v1',
          origin,
          input.appClientId,
          scope.shopId,
          scope.installationGeneration,
          scope.externalInstallationId,
          repairVersion,
        ]),
      )
      .digest('hex');
    const uri = `${origin}/api/webhooks/uninstall/${capability}`;
    const binding = {
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      externalInstallationId: scope.externalInstallationId,
      capabilityDigest: createHash('sha256').update(capability).digest('hex'),
    };
    const expected = {
      shopId: scope.providerShopId,
      installationId: scope.externalInstallationId,
      appClientId: input.appClientId,
    };
    // After the current-origin subscription is confirmed, an earlier origin's subscription for the
    // same installation is deleted at Shopify and recorded as superseded, which does not change the
    // repair version. That happens only once Shopify confirms the deletion or re-reads it as gone;
    // ambiguous outcomes leave it registered.
    const retireSuperseded = async () => {
      for (const old of await input.core.uninstallLifecycle.listSuperseded(binding)) {
        const oldBinding = { ...binding, capabilityDigest: old.capabilityDigest };
        const observed = await client.read(grant, expected, old.subscriptionId);
        if (observed && new URL(observed.uri).origin === origin) continue;
        if (observed && (await client.deleteForeign(grant, expected, observed)) !== 'deleted') {
          if ((await client.read(grant, expected, old.subscriptionId)) !== null) continue;
        }
        await input.core.uninstallLifecycle.supersede(oldBinding);
      }
    };
    const destination = await input.core.uninstallLifecycle.reserve(binding);
    if (destination.state === 'registered') {
      const current = await client.read(grant, expected, destination.subscriptionId!);
      if (current?.uri === uri) await retireSuperseded();
      if (current?.uri !== uri) {
        // read() proves the same positive current installation before/after.
        // Definite missing/drifted subscription gets a new immutable capability;
        // ambiguous reads throw before retirement and are never recreated.
        await input.core.uninstallLifecycle.retire(binding);
        if (repairs >= 1) throw new Error('Automatic lifecycle repair unavailable');
        return enroll(grant, scope, repairs + 1);
      }
      return;
    }
    if (destination.state === 'dispatched') {
      const found = await client.reconcile(grant, expected, uri);
      if (!found) throw new Error('Automatic lifecycle enrollment unresolved');
      await input.core.uninstallLifecycle.settle(binding, found.id);
      await retireSuperseded();
      return;
    }
    if (destination.state !== 'prepared' || !(await input.core.uninstallLifecycle.dispatch(binding)))
      throw new Error('Automatic lifecycle enrollment unavailable');
    const result = await client.create(grant, expected, uri);
    if (result.kind === 'acknowledged') {
      const confirmed = await client.read(grant, expected, result.subscription.id);
      if (confirmed?.uri !== uri) throw new Error('Automatic lifecycle enrollment unresolved');
      await input.core.uninstallLifecycle.settle(binding, confirmed.id);
      await retireSuperseded();
      return;
    }
    if (result.kind === 'rejected') await input.core.uninstallLifecycle.settle(binding, null);
    throw new Error('Automatic lifecycle enrollment unavailable');
  };
  return async (grant: UninstallSubscriptionGrant, scope: Scope): Promise<void> => {
    // Verified sessions for the same installation share in-flight enrollment.
    // Readiness still requires confirmed settlement; other processes retain the
    // durable dispatch fence and must reconcile rather than recreate a write.
    const key = JSON.stringify([
      grant.shop,
      scope.shopId,
      scope.installationGeneration,
      scope.externalInstallationId,
      scope.providerShopId,
    ]);
    const existing = pending.get(key);
    if (existing) return existing;
    const operation = enroll(grant, scope);
    pending.set(key, operation);
    try {
      await operation;
    } finally {
      pending.delete(key);
    }
  };
}

/** An active installation without a usable offline credential needs reauthorization or retirement, which
 * no retry provides. It is a warning at most once per installation per hour, not an enrollment failure. */
const LIFECYCLE_CREDENTIAL_SIGNAL_PERIOD_MS = 3_600_000;
const CREDENTIAL_SIGNALS = {
  missing: 'LIFECYCLE_CREDENTIAL_MISSING',
  reauth_required: 'LIFECYCLE_CREDENTIAL_REAUTH_REQUIRED',
  inactive: 'LIFECYCLE_INSTALLATION_INACTIVE',
} as const;

/** One tenant per pass; advance before IO so an unavailable shop cannot starve others. */
export function createUninstallEnrollmentReconciliation(input: {
  core: { uninstallLifecycle: Pick<DurableCore['uninstallLifecycle'], 'listActive'> };
  credentials: {
    acquire(scope: {
      shopId: string;
      installationGeneration: string;
    }): Promise<
      | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
      | { kind: 'inactive' | 'missing' | 'reauth_required' }
      | { kind: 'temporarily_unavailable'; cause?: CredentialUnavailableCause }
    >;
    /** Shopify answered 401 to this version's unexpired access token: force one refresh (#790). */
    rejected?(input: { shopId: string; installationGeneration: string; credentialVersion: string }): Promise<unknown>;
  };
  enroll: ReturnType<typeof createAutomaticUninstallEnrollment>;
  logger: Pick<Observability['logger'], 'warn'>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const signalledAt = new Map<string, number>();
  let after: string | null = null;
  return {
    async runOnce() {
      let scopes = await input.core.uninstallLifecycle.listActive(after, 1);
      if (!scopes.length) {
        after = null;
        scopes = await input.core.uninstallLifecycle.listActive(null, 1);
      }
      const scope = scopes[0];
      if (!scope) return;
      after = scope.shopId;
      const acquired = await input.credentials.acquire(scope);
      const installation = JSON.stringify([scope.shopId, scope.installationGeneration]);
      if (acquired.kind === 'missing' || acquired.kind === 'reauth_required' || acquired.kind === 'inactive') {
        const last = signalledAt.get(installation);
        if (last === undefined || now() - last >= LIFECYCLE_CREDENTIAL_SIGNAL_PERIOD_MS) {
          signalledAt.set(installation, now());
          // Reporting cannot turn the skipped installation into an enrollment failure.
          try {
            input.logger.warn('lifecycle_credential_unavailable', {
              shopId: scope.shopId,
              errorClass: CREDENTIAL_SIGNALS[acquired.kind],
            });
          } catch {}
        }
        return;
      }
      signalledAt.delete(installation);
      // A failure names this installation and keeps its cause for the worker's failure line.
      try {
        if (acquired.kind !== 'usable') throw credentialFailure(acquired);
        if (acquired.accessExpiresAt.getTime() <= now()) throw new WorkerCredentialError('expired');
        if (acquired.shopDomain !== scope.shopDomain) throw new WorkerCredentialError('domain_mismatch');
        await input.enroll({ shop: acquired.shopDomain, accessToken: acquired.accessToken }, scope);
      } catch (error) {
        if (acquired.kind === 'usable')
          await reportRejectedCredential(input.credentials, scope, acquired.credentialVersion, error);
        throw new WorkerTargetFailure(scope, error);
      }
    },
  };
}
