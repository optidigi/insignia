import { CREDENTIAL_MARGIN_MS } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type { resolveRuntimeReleaseProfile } from '@insignia/shopify';
import { RELEASE_FRESHNESS_MS } from '../buyer/release-refresh.ts';
import type { AdminActor } from './contracts.js';
import {
  createPublicationReleaseRefresh,
  lastingReleaseRecords,
  PUBLICATION_RELEASE_REFRESH_AFTER_MS,
  releaseLifeStartedAt,
} from './publication-release.ts';
import { publicationStage } from './publication-timing.js';
import {
  createDemandDrivenReleaseReader,
  type ReleaseVerificationCollector,
  type TrustedReleaseEvidenceRecordsPort,
} from './release-evidence.js';
import type { StaffSessions } from './staff-session.ts';

type ReleaseEvidence = NonNullable<Awaited<ReturnType<TrustedReleaseEvidenceRecordsPort['read']>>>;

/**
 * Whether this release of the app may publish for an actor right now: reads the store's trusted release
 * record, has a new one collected when a step needs it, and keeps it fresh while a publish is in progress.
 */
export function createPublicationAuthority({
  core,
  sessions: { active, grant },
  releaseProfile,
  appClientId,
  collector,
  refreshAhead: refreshDuringPublish,
}: {
  core: DurableCore;
  sessions: Pick<StaffSessions, 'active' | 'grant'>;
  releaseProfile: ReturnType<typeof resolveRuntimeReleaseProfile>;
  appClientId: string;
  /** Without one nothing is verified here; the passive activation gates still deny absent evidence. */
  collector: ReleaseVerificationCollector | undefined;
  /** Owner decision 3: keep the record fresh in the background while a publish is in progress. */
  refreshAhead: boolean;
}) {
  /** The release records each actor last verified, for the write gate. */
  const verified = new WeakMap<AdminActor, ReleaseEvidence>();
  const verifications = new WeakMap<AdminActor, TrustedReleaseEvidenceRecordsPort>();
  const refreshReaders = new WeakMap<AdminActor, TrustedReleaseEvidenceRecordsPort>();
  const collecting = new Map<string, Promise<string | null>>();
  const releaseRequest = (actor: AdminActor) => ({
    scope: { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration, appClientId },
    expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
    now: new Date(),
  });
  /** The actor's stored release record while it is fresh; collects nothing. */
  const stored = (actor: AdminActor) => core.trustedReleaseRecords.read(releaseRequest(actor));
  /** The actor's demand-driven release reader. `refreshAhead` (the publish's background refresh) treats a
   * record older than PUBLICATION_RELEASE_REFRESH_AFTER_MS as missing, so it collects ahead of expiry; a step's
   * reader treats one that lapses within PUBLICATION_STEP_RELEASE_LEAD_MS as missing. Both share
   * `collecting`, so one shop has one collection in flight. */
  async function releaseReader(
    actor: AdminActor,
    refreshAhead: boolean,
  ): Promise<TrustedReleaseEvidenceRecordsPort | null> {
    const readers = refreshAhead ? refreshReaders : verifications;
    const cached = readers.get(actor);
    if (cached) return cached;
    if (!collector) return null;
    const online = grant(actor);
    const scope = await core.tenants.getActiveAuthorizationScope({
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope) return null;
    const deadlineMs = Math.min(actor.expiresAtMs, online.expiresAtMs - CREDENTIAL_MARGIN_MS, Date.now() + 300_000);
    const reader = createDemandDrivenReleaseReader({
      releaseProfile: releaseProfile.name,
      records: refreshAhead
        ? {
            read: (request) =>
              core.trustedReleaseRecords.read({
                ...request,
                now: new Date(+request.now + RELEASE_FRESHNESS_MS - PUBLICATION_RELEASE_REFRESH_AFTER_MS),
              }),
          }
        : // A step reuses a record only while it outlasts the step's writes; else it collects or joins.
          lastingReleaseRecords(core.trustedReleaseRecords),
      // A collection on a publish request is its own timing span; a background refresh has none.
      collector: refreshAhead
        ? collector
        : { collect: (request) => publicationStage('release-collect', () => collector.collect(request)) },
      binding: {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        appClientId,
        authorizationGeneration: scope.authorizationGeneration,
        authorizationEpoch: scope.authorizationEpoch,
        externalInstallationId: actor.installationId,
      },
      deadline: () => deadlineMs,
      inFlight: collecting,
      // A step that joined a collection it did not start (usually the background refresh) and got no
      // record collects once on its own, as it would have without the refresh.
      collectAfterJoinedMiss: !refreshAhead,
      async isCurrent() {
        await active(actor);
        grant(actor);
        const managed = await core.tenants.getManagedInstallationState(actor.shop);
        if (
          !managed?.active ||
          managed.shopId !== actor.tenantShopId ||
          managed.currentGeneration !== actor.installationGeneration ||
          managed.externalInstallationId !== actor.installationId
        )
          throw new Error('Publication installation changed');
        const current = await core.tenants.getActiveAuthorizationScope({
          shopId: actor.tenantShopId,
          installationGeneration: actor.installationGeneration,
        });
        if (
          current?.authorizationGeneration !== scope.authorizationGeneration ||
          current.authorizationEpoch !== scope.authorizationEpoch
        )
          throw new Error('Publication authorization changed');
      },
    });
    readers.set(actor, reader);
    return reader;
  }
  /** Verifies the release for the actor's next step, collecting a record when none lasts long enough. */
  async function verify(actor: AdminActor): Promise<boolean> {
    if (!collector) return true; // Existing passive gates still deny absent authority.
    await active(actor);
    grant(actor);
    const reader = await releaseReader(actor, false);
    if (!reader) return false;
    const evidence = await reader.read(releaseRequest(actor));
    if (evidence) verified.set(actor, evidence);
    else verified.delete(actor);
    return evidence !== null;
  }
  /** The write gate: the release this actor last verified still holds at this instant. */
  function mayWrite(actor: AdminActor) {
    if (!collector) return true;
    const evidence = verified.get(actor);
    const at = Date.now();
    const observed = Date.parse(evidence?.record.attestation.observedAt ?? '');
    const expires = Date.parse(evidence?.record.attestation.expiresAt ?? '');
    return (
      actor.expiresAtMs > at && Number.isFinite(observed) && observed <= at && at - observed <= 30_000 && at < expires
    );
  }
  /** While a publish is in progress its release record is kept fresh off the request path; each
   * step still verifies its own record (above) and the write gate still uses that step's evidence. */
  const refresh = createPublicationReleaseRefresh<AdminActor>({
    async refresh(actor) {
      await active(actor);
      grant(actor);
      const reader = await releaseReader(actor, true);
      const evidence = reader ? await reader.read(releaseRequest(actor)) : null;
      // Timed from the record's attested life, which can be shorter than 30 s from its observation.
      return evidence ? releaseLifeStartedAt(evidence.record.attestation) : null;
    },
    async observedAt(actor) {
      const evidence = await stored(actor);
      return evidence ? releaseLifeStartedAt(evidence.record.attestation) : null;
    },
  });
  return {
    stored,
    verify,
    mayWrite,
    /** Runs a publish with its release record kept fresh in the background. */
    async whilePublishing<T>(actor: AdminActor, publish: () => Promise<T>): Promise<T> {
      const end = collector && refreshDuringPublish ? refresh.begin(actor) : () => {};
      try {
        return await publish();
      } finally {
        end();
      }
    },
  };
}
export type PublicationAuthority = ReturnType<typeof createPublicationAuthority>;
