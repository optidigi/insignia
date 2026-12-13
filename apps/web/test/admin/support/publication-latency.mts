// Shared model of production publication latency (#436, #466, #468, owner decisions of 25 Nov 2026 and
// decision 3). Its tests are split over publication-latency*.test.mts so the web-backend CI shards
// run them in parallel; each test still builds its own durable core and synthetic store.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { ExpectedFunctionBuild, FunctionArtifactIdentity } from '@insignia/application';
import { SigningKeyLifecycle } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { PublicationTimingDiagnostic } from '@insignia/observability';
import {
  createShopifyAvailabilityHoldV3Port,
  PublicationAdminError,
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import { adminAuthorityExpiry } from '../../../src/server/admin/auth.ts';
import type { AdminActor } from '../../../src/server/admin/contracts.ts';
import { handleAdminRequest } from '../../../src/server/admin/http.ts';
import { createInspectionGate } from '../../../src/server/admin/inspection-gate.ts';
import { createMerchantPublicationPreviews } from '../../../src/server/admin/merchant-previews.ts';
import {
  createPublicationReleaseRefresh,
  lastingReleaseRecords,
  PUBLICATION_RELEASE_REFRESH_AFTER_MS,
  PUBLICATION_STEP_RELEASE_LEAD_MS,
} from '../../../src/server/admin/publication-release.ts';
import { publicationCall } from '../../../src/server/admin/publication-timing.ts';
import {
  createDemandDrivenReleaseReader,
  createServerActivationReadiness,
} from '../../../src/server/admin/release-evidence.ts';
import { RELEASE_REFRESH_LEAD_MS } from '../../../src/server/admin/release-verification.ts';
import { RELEASE_FRESHNESS_MS } from '../../../src/server/buyer/release-refresh.ts';
import { adminServices, createProductionConfigService } from './fixtures.mts';
import { captureSyntheticPublicationPreviews } from './publication-previews.mts';

export type Remote = Parameters<DurableCore['productionPublications']['create']>[0]['remote'];

export const database = process.env.DATABASE_URL;
// Every synthetic provider call waits this long, so the request time reflects its serial provider work.
export const latencyMs = Number(process.env.PUBLICATION_LATENCY_MS ?? 100);
export const delay = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
// #468: the largest step, in serial provider rounds; see PUBLICATION_STEP_MARGIN_MS. It was 13 before
// #656 slice O1 (bounded at 15 then), 8 after O1, and 4 after O2 read each hold check in one document. Since
// O4 the step that commits the hold intent also acquires the hold: the snapshot's two documents, then the
// acquisition's pre-write read, DRAFT write and readback, 5.
export const LARGEST_STEP_ROUNDS = 5;

/** #468: production's Admin call latency as measured in November 2026, 350 ms a call. The timing tests
 * run at it as the conservative figure; at this rate 69 serial rounds are ~24 s of provider wait. */
export const VIRTUAL_CALL_MS = 350;
/** #656: production's later, lower measurement. A first publication of 69 rounds took about 14.8 s
 * server-side, about 155 ms a serial round. Used only for the diagnostic estimate; the timing tests keep
 * VIRTUAL_CALL_MS, and the round count is what the latency test bounds. */
export const PRODUCTION_ROUND_MS = 155;
/** #656: the first publication's serial provider rounds. 69 before slice O1 dropped or overlapped
 * redundant reads (every hold-safety read before a write is kept), 54 after it, 33 after O2 read
 * each availability check's product and sales channels in one aliased document, and 32 since O4: the restore
 * follows the activation decision without the publication's separate active check of the three fields (the
 * restore checks them itself). The #436 test publishes a draft with editor labels, as merchants' drafts are;
 * before O4 its post-command decision read the Partner subscription again, one round more (34). */
export const FIRST_PUBLICATION_ROUNDS = 32;
/** A trusted release collection (spec: ~4.5–6 s). */
export const COLLECTION_MS = 5_000;
/** How much earlier than its delay (real ms) the model's refresh timers fire; see releaseModel. */
export const TIMER_EARLY_MS = 2;
export type ReleaseModel = {
  /** Keep the record fresh in the background while the publish runs (production.ts). */
  background: boolean;
  /** Age of the stored record when the publish starts; null when there is none. */
  recordAgeMs: number | null;
  /** Collections (1-based, in start order) that stop without a record. */
  failing?: (collection: number) => boolean;
};

/**
 * Release verification as production.ts composes it for a publish, on a clock that runs
 * VIRTUAL_CALL_MS / latencyMs faster than real time, so a synthetic provider call takes production
 * time: the real demand-driven reader under the unchanged 30 s freshness, a collector that takes
 * COLLECTION_MS (and, like the collector process, reuses a record fresh for another RELEASE_REFRESH_LEAD_MS), the write
 * gate on the step's own evidence and, when enabled, the publish-scoped background refresh sharing
 * the reader's single-flight map.
 */
export function releaseModel(config: ReleaseModel) {
  const scale = VIRTUAL_CALL_MS / latencyMs;
  const origin = performance.now();
  const base = Date.parse('2026-10-01T12:00:00.000Z');
  const clock = () => base + (performance.now() - origin) * scale;
  const iso = (ms: number) => new Date(ms).toISOString();
  let stored: { recordId: string; observedAt: number } | null =
    config.recordAgeMs === null ? null : { recordId: randomUUID(), observedAt: clock() - config.recordAgeMs };
  const evidenceAt = (at: number) =>
    stored && stored.observedAt <= at && at - stored.observedAt <= RELEASE_FRESHNESS_MS
      ? ({
          record: {
            recordId: stored.recordId,
            attestation: {
              observedAt: iso(stored.observedAt),
              expiresAt: iso(stored.observedAt + RELEASE_FRESHNESS_MS),
            },
          },
        } as never as Awaited<ReturnType<ReturnType<typeof createDemandDrivenReleaseReader>['read']>>)
      : null;
  const stats = {
    /** Collections started by a publication step, which waits for them. */
    synchronous: 0,
    /** Collections started by the background refresh. */
    background: 0,
    maxConcurrent: 0,
    /** Virtual time the publish spent in its release checks (critical path). */
    waitMs: 0,
    /** Each release check's virtual wait, in order (a request's first check is its preparation). */
    waits: [] as number[],
    /** Synchronous collections each release check started, in the same order. */
    collectedBy: [] as number[],
    /** Virtual start time of each background collection. */
    backgroundStarts: [] as number[],
    checks: 0,
    /** Writes the release write gate refused because the step's own evidence lapsed mid-step. */
    refusedWrites: 0,
    /** Of those, writes refused within PUBLICATION_STEP_RELEASE_LEAD_MS of their step's release check:
     * the step rule makes this impossible, however slow the runner. */
    refusedWithinLead: 0,
  };
  let running = 0;
  const collector = (kind: 'synchronous' | 'background') => ({
    async collect(request: { requestId: string }) {
      const reusable = evidenceAt(clock() + RELEASE_REFRESH_LEAD_MS);
      if (reusable)
        return { requestId: request.requestId, recordId: reusable.record.recordId, state: 'COMPLETE' as const };
      stats[kind]++;
      if (kind === 'background') stats.backgroundStarts.push(clock());
      stats.maxConcurrent = Math.max(stats.maxConcurrent, ++running);
      const begun = clock();
      try {
        await new Promise((resolve) => setTimeout(resolve, COLLECTION_MS / scale));
      } finally {
        running--;
      }
      if (config.failing?.(stats.synchronous + stats.background))
        return { requestId: request.requestId, recordId: null, state: 'STOPPED' as const };
      stored = { recordId: randomUUID(), observedAt: begun + 1_000 };
      return { requestId: request.requestId, recordId: stored.recordId, state: 'COMPLETE' as const };
    },
  });
  const binding = {
    shopId: 'synthetic-tenant',
    installationGeneration: '1',
    appClientId: 'a'.repeat(32),
    authorizationGeneration: randomUUID(),
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/1',
  };
  const activeVersionRef = resolveRuntimeReleaseProfile().activeVersionRef;
  const collecting = new Map<string, Promise<string | null>>();
  const reader = (refreshAhead: boolean) =>
    createDemandDrivenReleaseReader({
      // As production.ts: the refresh reads 13 s ahead (asks at 17 s of age); a step reuses only a record that outlasts its writes.
      records: refreshAhead
        ? {
            read: async (request) =>
              evidenceAt(+request.now + RELEASE_FRESHNESS_MS - PUBLICATION_RELEASE_REFRESH_AFTER_MS),
          }
        : lastingReleaseRecords({ read: async (request) => evidenceAt(+request.now) }),
      binding,
      collector: collector(refreshAhead ? 'background' : 'synchronous'),
      isCurrent: async () => {},
      deadline: () => clock() + 300_000,
      now: () => new Date(clock()),
      inFlight: collecting,
      // As production.ts: a publication step that joined a collection it did not start, which ended
      // without a record, collects once on its own; the background refresh does not.
      ...(refreshAhead ? {} : { collectAfterJoinedMiss: true }),
    });
  const read = (target: ReturnType<typeof reader>) =>
    target.read({ scope: binding, expectedActiveAppVersionRef: activeVersionRef, now: new Date(clock()) });
  const publishing = reader(false);
  let verified: ReturnType<typeof evidenceAt> = null;
  let checkedAt = Number.NEGATIVE_INFINITY;
  const refreshing = reader(true);
  const refresh = createPublicationReleaseRefresh<AdminActor>({
    async refresh() {
      const evidence = await read(refreshing);
      return evidence ? Date.parse(evidence.record.attestation.observedAt) : null;
    },
    async observedAt() {
      const evidence = evidenceAt(clock());
      return evidence ? Date.parse(evidence.record.attestation.observedAt) : null;
    },
    clock,
    // Node runs a timer up to ~2 ms before its delay as performance.now() measures it (and 1 ms by
    // Date.now()); always firing that early keeps the refresh's due-time guard exercised on any runner.
    setTimer: (run, delayMs) => setTimeout(run, Math.max(0, delayMs / scale - TIMER_EARLY_MS)),
  });
  return {
    stats,
    clock,
    /** A publication step's release check, as production.ts `verifyPublicationRelease`. */
    async verify() {
      const started = clock();
      const collected = stats.synchronous;
      stats.checks++;
      try {
        checkedAt = started;
        verified = await read(publishing);
        return verified !== null;
      } finally {
        stats.waitMs += clock() - started;
        stats.waits.push(Math.round(clock() - started));
        // Checks run one at a time, so a synchronous collection belongs to the check in progress.
        stats.collectedBy.push(stats.synchronous - collected);
      }
    },
    /** The release part of production.ts `publicationAuthorityFresh`, on the step's own evidence. */
    fresh() {
      const at = clock();
      const observed = Date.parse(verified?.record.attestation.observedAt ?? '');
      const fresh = Number.isFinite(observed) && observed <= at && at - observed <= RELEASE_FRESHNESS_MS;
      if (!fresh) stats.refusedWrites++;
      if (!fresh && verified && at - checkedAt <= PUBLICATION_STEP_RELEASE_LEAD_MS) stats.refusedWithinLead++;
      return fresh;
    },
    begin: (actor: AdminActor) => (config.background ? refresh.begin(actor) : () => {}),
    close: () => refresh.close(),
  };
}

/**
 * A first publication (ACTIVE product, so the owned availability hold and restore really
 * dispatch) through the real admin HTTP route, merchant-config loop and PG activation coordinator.
 * Every provider port is a counted double with the same latency, so the provider-call budget is
 * the request's serial wait. `authenticate` answers the current `actor` (one per request session).
 * With `tokens` set it models session tokens instead: a request's bearer names its token's expiry
 * (`Bearer synthetic-identity.<ms>`), an expired one is rejected, and the actor's authority is derived
 * as auth.ts derives it (`legacy`: the rule before the owner decision of 25 Nov 2026, ending with the token).
 */
export type Preparation = (actor: AdminActor) => Promise<{ ready: boolean; reason: string | null; resend?: true }>;
/**
 * #656 O3: the work before the durable publish command, shaped as production composes it, in serial
 * provider rounds of `latencyMs`. Staging's medians (10 runs, before O1) at ~155 ms a round: the fresh staff
 * exchange 777 ms (5 rounds), the Partner subscription read 664 ms (4), preview capture 1122 ms: the product
 * read, the image read, the private inspection (3) and two stored objects. Capture is the production
 * composition (`createMerchantPublicationPreviews`) on the real preview store; only its ports are doubles.
 */
export type PreCommandModel = {
  authenticationRounds: number;
  subscriptionRounds: number;
  inspectionRounds: number;
  /** The fresh staff exchange's answer; the route's own (cached) authentication always succeeds. */
  fresh?: () => 'accept' | 'refuse' | 'no-edit' | 'unavailable';
  /** The Partner subscription read fails. */
  subscriptionFails?: () => boolean;
  /** The image's inspected width; the draft says 800. */
  inspectedWidth?: () => number;
  /** The product image read's rounds (1 by default); an aborted read stops at the next round. */
  imageReadRounds?: number;
  /** #656 S2: rounds of the first availability document read ahead (1 by default); aborted, it stops at the next. */
  availabilityAheadRounds?: number;
};
export const STAGING_PRE_COMMAND: PreCommandModel = {
  authenticationRounds: 5,
  subscriptionRounds: 4,
  inspectionRounds: 3,
};
export async function firstPublication(
  core: DurableCore,
  options: {
    preparePublication?: Preparation;
    release?: ReturnType<typeof releaseModel>;
    preCommand?: PreCommandModel;
    /** Editor labels on the draft, as a merchant's saved draft carries them. The immutable revision
     * publish decides on after its command has none. */
    labels?: boolean;
  } = {},
) {
  const preCommand = options.preCommand;
  const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const release = options.release;
  const shopId = randomUUID();
  const configId = randomUUID();
  const clientId = 'a'.repeat(32);
  const appId = '99999001';
  const productId = '42';
  const providerShop = String(BigInt(`0x${shopId.replaceAll('-', '').slice(0, 15)}`));
  const now = () => new Date('2026-10-01T12:00:00.000Z');
  await core.transactions.run(async (tx) => {
    await core.tenants.createShop(tx, {
      shopId,
      shopDomain: `s${shopId.replaceAll('-', '')}.myshopify.com`,
      shopifyShopId: providerShop,
    });
    await core.configs.createConfig(tx, {
      shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: 'm3-config-draft-v1',
      draftValue: {
        version: 'm5-merchant-draft-v1',
        mode: 'required',
        shopCurrency: 'USD',
        ...(options.labels ? { labels: { methods: { print: 'Screen print' } } } : {}),
        methods: [{ id: 'print' }],
        placements: [{ id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: false }],
        productionOptions: [],
        pricingRules: [],
        geometry: {
          version: 'm5-geometry-v1',
          views: [
            {
              id: 'front',
              image: { revisionId: 'product_42', width: 800, height: 900 },
              variantImages: [],
              placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
            },
          ],
          steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 80, height: 60 } }],
        },
      },
    });
  });
  const scope = await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' });
  assert(scope);
  const lifecycle = new SigningKeyLifecycle(core.signingKeys, {
    currentKeyId: 'synthetic-wrap',
    keys: { 'synthetic-wrap': Buffer.alloc(32, 1) },
  });
  await lifecycle.createPending({ scope, keyId: 7, firstDay: 20000, lastDay: 30000, seed: Buffer.alloc(32, 2) });
  await lifecycle.activate(scope, 7);

  const calls = new Map<string, number>();
  let tokens: { legacy: boolean; grantExpiresAtMs: number } | null = null;
  // Shopify refuses every call with a revoked online staff token.
  let grantRevoked = false;
  // Runs after each acknowledged provider write, between two persisted publication steps.
  let afterWrite: ((label: string) => void) | undefined;
  // Runs as each provider call starts, inside a publication step.
  let beforeCall: ((label: string) => void) | undefined;
  // Runs as each provider call's latency ends, before it answers.
  let afterCall: ((label: string) => void) | undefined;
  // A round is one call latency of serial provider wait. Calls started together (within half a
  // latency of the round's first call) share it; a call started later opens the next round, even
  // while an overlapping read started a round earlier is still in flight (#656). So rounds x
  // latency is the request's provider wait.
  let rounds = 0;
  let roundStartedAt = Number.NEGATIVE_INFINITY;
  /** Each call's label and start time, and each fresh exchange's end ('fresh authenticated'). */
  const events: { label: string; at: number }[] = [];
  const count = async (label: string) => {
    if (grantRevoked) throw new PublicationAdminError('unauthorized');
    beforeCall?.(label);
    calls.set(label, (calls.get(label) ?? 0) + 1);
    const startedAt = performance.now();
    events.push({ label, at: startedAt });
    if (startedAt - roundStartedAt >= latencyMs / 2) {
      rounds++;
      roundStartedAt = startedAt;
    }
    await delay();
    afterCall?.(label);
  };
  const cells = new Map();
  const keys = {
    public_config: 'insignia_public_config_v2',
    registration: 'insignia_registration_v2',
    policy: 'insignia_policy_v2',
  };
  // As composed in production.ts (#656 O4), each field read and write is counted in the request's call summary.
  const remote: Remote = {
    read: (target) =>
      publicationCall('field-read', async () => {
        await count('metafield read');
        return cells.get(target.field) ?? null;
      }),
    set: (target, beforeSend?: () => boolean) => publicationCall('field-write', () => write(target, beforeSend)),
  };
  async function write(target: Parameters<Remote['set']>[0], beforeSend?: () => boolean) {
    {
      // As composed in production.ts: a field write is sent only while the staff session is current.
      if (!authorityFresh() || beforeSend?.() === false) throw new PublicationAdminError('not_dispatched');
      await count('metafield write');
      assert.equal(cells.get(target.field)?.compareDigest ?? null, target.compareDigest);
      const observed = {
        ownerId: target.productId ?? target.shopifyShopId,
        namespace: `app--${appId}`,
        key: keys[target.field],
        type: target.field === 'public_config' ? 'json' : 'single_line_text_field',
        value: target.value,
        compareDigest: createHash('sha256').update(target.value).digest('hex'),
      };
      cells.set(target.field, observed);
      afterWrite?.('metafield write');
      return { observed };
    }
  }
  // Four sales channels, as on the development store's published products.
  const channels = [301, 302, 303, 304];
  let status = 'ACTIVE';
  let version = 0;
  const product = () => ({
    __typename: 'Product',
    id: `gid://shopify/Product/${productId}`,
    status,
    updatedAt: `2026-10-01T11:00:0${version}.000Z`,
    publishedAt: null,
    onlineStoreUrl: null,
    resourcePublications: {
      nodes:
        status === 'ACTIVE'
          ? channels.map((id) => ({
              publication: { id: `gid://shopify/Publication/${id}` },
              isPublished: true,
              publishDate: '2026-10-01T11:00:00Z',
            }))
          : [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false },
    },
  });
  const availability = createShopifyAvailabilityHoldV3Port({
    now,
    beforeWrite: () => authorityFresh(),
    isCurrent: async (supplied) =>
      supplied.shopifyShopId === `gid://shopify/Shop/${providerShop}` && supplied.appClientId === clientId,
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-test-only',
        accessExpiresAt: new Date('2026-10-02T00:00:00Z'),
      }),
    },
    fetchImpl: (url, init) => providerFetch(url, init),
    timeCall: publicationCall,
  });
  async function providerFetch(_url: unknown, init?: RequestInit, aheadRounds = 1): Promise<Response> {
    {
      const body = JSON.parse(String(init?.body));
      // #656 S2: a read ahead that is aborted stops at its next round, as a fetch does on its signal.
      for (let round = 1; round < aheadRounds; round++) {
        if (init?.signal?.aborted) break;
        await count('availability read ahead wait');
      }
      if (init?.signal?.aborted) {
        events.push({ label: 'availability read ahead aborted', at: performance.now() });
        throw new DOMException('Synthetic availability read aborted', 'AbortError');
      }
      if (body.query.startsWith('mutation')) {
        await count('product status write');
        status = body.variables.product.status;
        version++;
        afterWrite?.('product status write');
        return Response.json({ data: { productUpdate: { product: product(), userErrors: [] } } });
      }
      // #656 O2: one aliased document reads the product (`productId`) and its sales channels (a0, a1, ...);
      // a document without the product reads further channels only.
      await count(body.variables.productId === undefined ? 'sales channel read' : 'product availability read');
      const data: Record<string, unknown> = {
        shop: { id: `gid://shopify/Shop/${providerShop}` },
        currentAppInstallation: {
          app: { apiKey: clientId },
          accessScopes: [{ handle: 'read_products' }, { handle: 'write_products' }, { handle: 'read_publications' }],
        },
      };
      if (body.variables.productId !== undefined) data.node = product();
      for (const [key, id] of Object.entries(body.variables))
        if (/^a[0-9]+$/.test(key))
          data[key] = {
            __typename: 'Publication',
            id,
            autoPublish: true,
            supportsFuturePublishing: true,
            includedProducts: {
              nodes: [{ id: `gid://shopify/Product/${productId}` }],
              pageInfo: { hasNextPage: false, hasPreviousPage: false },
            },
          };
      return Response.json({ data });
    }
  }
  const object = (kind: 'transform' | 'validation'): FunctionArtifactIdentity => ({
    functionId: `gid://shopify/ShopifyFunction/${kind === 'transform' ? '1' : '2'}`,
    handle: `synthetic-${kind}`,
    apiType: kind === 'transform' ? 'cart_transform' : 'cart_checkout_validation',
    apiVersion: '2026-07',
    inputQuerySha256: 'b'.repeat(64),
    wasmSha256: 'c'.repeat(64),
  });
  const artifactScope = { shopId, installationGeneration: '1', appClientId: clientId };
  const build: ExpectedFunctionBuild = {
    ...artifactScope,
    schemaVersion: 1,
    sourceCommit: 'd'.repeat(40),
    appVersionRef: 'synthetic-release',
    devPreviewRef: null,
    transform: object('transform'),
    validation: object('validation'),
  };
  const strip = ({ wasmSha256: _wasm, ...rest }: FunctionArtifactIdentity) => rest;
  const readiness = createServerActivationReadiness(
    {
      expectedBuild: { read: async () => build },
      observeFunctions: async () => {
        await count('function read');
        return {
          transform: 'present',
          validation: 'present',
          observation: {
            ...artifactScope,
            observedAt: now().toISOString(),
            transform: strip(build.transform),
            validation: strip(build.validation),
          },
        };
      },
      currentDay: () => 20727,
    },
    {
      read: async () => ({
        version: 'm5-trusted-release-v1',
        recordId: 'synthetic-release-1',
        activeAppVersionRef: 'synthetic-release',
        attestation: {
          ...build,
          evidenceKind: 'RELEASE_BOUND',
          observedAt: now().toISOString(),
          expiresAt: '2026-10-02T00:00:00Z',
        },
      }),
    },
  );
  const activation = core.productionActivations.create({
    appId,
    appClientId: clientId,
    remote,
    availability,
    readiness,
    now,
    maxObservationAgeMs: 1000,
    beforeWrite: () => authorityFresh(),
  });
  // Each publication or activation advance is one step between persisted states (#468 margin).
  const steps: { kind: string; ms: number; rounds: number }[] = [];
  const step =
    <A extends unknown[], R>(kind: string, advance: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const started = performance.now();
      const before = rounds;
      try {
        return await advance(...args);
      } finally {
        steps.push({ kind, ms: Math.round(performance.now() - started), rounds: rounds - before });
      }
    };
  // As production.ts: each advance first checks (and if stale collects) its own release record.
  const releaseChecked =
    <A extends unknown[], R>(advance: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (release && !(await release.verify())) throw new Error('Publication verification unavailable');
      return advance(...args);
    };
  const measured = {
    ...activation,
    advance: step('activation', releaseChecked(activation.advance)),
    publications: {
      ...activation.publications,
      advance: step('publication', releaseChecked(activation.publications.advance)),
    },
  };
  let actor: AdminActor = {
    shop: `s${shopId.replaceAll('-', '')}.myshopify.com`,
    shopId: `gid://shopify/Shop/${providerShop}`,
    tenantShopId: shopId,
    installationGeneration: '1',
    installationId: 'synthetic-install',
    staffId: 'synthetic-staff',
    sessionId: 'synthetic-session',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
  };
  // The session part of production.ts's publicationAuthorityFresh, checked before every write.
  const authorityFresh = () => actor.expiresAtMs > Date.now() && (release?.fresh() ?? true);
  const catalog = {
    get: async (_actor: unknown, gid: string) => {
      await count('product read');
      return gid === `gid://shopify/Product/${productId}`
        ? { id: gid, title: 'Synthetic admin shirt', status, imageUrl: null, variants: [] }
        : null;
    },
    shopCurrency: async () => {
      await count('shop currency read');
      return 'USD';
    },
  };
  let denials = 0;
  // A decision per draft, in place of the default (allowed unless a denial is queued).
  let decider:
    | ((draft: MerchantDraft) => { allowed: boolean; reason: string | null; singleProduct?: boolean })
    | undefined;
  const decision = () => {
    if (denials > 0) {
      denials--;
      return { allowed: false, reason: 'Synthetic subscription lapsed' };
    }
    return { allowed: true, reason: null };
  };
  // Effects the gates must precede: preview rows, claims and stored objects, and preparation.
  const effects: { label: string; at: number }[] = [];
  const effect = (label: string) => effects.push({ label, at: performance.now() });
  let previewRowReads = 0;
  // As production.ts: one private decoder per web instance, which the read-ahead uses only while it is free.
  const inspection = createInspectionGate(async (bytes) => {
    for (let round = 0; round < (preCommand?.inspectionRounds ?? 0); round++) await count('inspection');
    return {
      version: 'm6-inspection-v1',
      mimeType: 'image/png',
      width: preCommand?.inspectedWidth?.() ?? 800,
      height: 900,
      originalSha256: createHash('sha256').update(bytes).digest('hex'),
      preview: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
      previewMimeType: 'image/png',
    };
  });
  const previews = preCommand
    ? createMerchantPublicationPreviews({
        store: {
          ...core.merchantPreviews,
          get: (...args) => {
            previewRowReads++;
            return core.merchantPreviews.get(...args);
          },
          prepare: (...args) => {
            effect('preview row');
            return core.merchantPreviews.prepare(...args);
          },
          beginCapture: (...args) => {
            effect('preview claim');
            return core.merchantPreviews.beginCapture(...args);
          },
          finishCapture: (...args) => {
            effect('preview finish');
            return core.merchantPreviews.finishCapture(...args);
          },
        },
        storage: async () => {
          const objects = new Map<string, Uint8Array>();
          return {
            presignUpload: async () => {
              throw new Error('not used');
            },
            presignRead: async () => {
              throw new Error('not used');
            },
            putImmutable: async ({ key, bytes }) => {
              effect('preview object');
              await count('preview object write');
              objects.set(key, Uint8Array.from(bytes));
            },
            read: async ({ key }) => objects.get(key) ?? null,
            remove: async ({ key }) => {
              objects.delete(key);
            },
          } as Awaited<ReturnType<Parameters<typeof createMerchantPublicationPreviews>[0]['storage']>>;
        },
        current: async () => {},
        readProduct: async (_owner, gid) => {
          await count('preview product read');
          return {
            id: gid,
            title: 'Synthetic admin shirt',
            status: 'ACTIVE',
            image: { url: 'https://cdn.shopify.com/synthetic.png', alt: null, width: 800, height: 900 },
            variants: [],
            variantsTruncated: false,
          };
        },
        readImage: async (_product, _id, signal) => {
          for (let round = 0; round < (preCommand.imageReadRounds ?? 1); round++) {
            if (signal?.aborted) {
              events.push({ label: 'product image read aborted', at: performance.now() });
              throw new Error('Synthetic image read aborted');
            }
            await count('product image read');
          }
          return imageBytes;
        },
        inspect: inspection.inspect,
        inspectAhead: inspection.inspectAhead,
      })
    : undefined;
  let preparations = 0;
  const configs = createProductionConfigService({
    core,
    catalog,
    // With `preCommand`, as production.ts: the whole Partner read, then the decision.
    eligibility: async (_actor, draft) => {
      for (let round = 0; round < (preCommand?.subscriptionRounds ?? 1); round++) await count('subscription read');
      if (preCommand?.subscriptionFails?.()) throw new Error('Synthetic Partner read failed');
      return decider ? decider(draft) : decision();
    },
    // As production.ts: the actor-only Partner read, then a decision per draft.
    readEligibility: async () => {
      for (let round = 0; round < (preCommand?.subscriptionRounds ?? 1); round++) await count('subscription read');
      if (preCommand?.subscriptionFails?.()) throw new Error('Synthetic Partner read failed');
      const decided = decision();
      return async (draft) => (decider ? decider(draft) : decided);
    },
    publication: () => measured.publications,
    activation: () => measured,
    // #656 S2, as production.ts: the pre-hold snapshot read ahead on its own port, on the actor's own scope.
    ...(preCommand
      ? {
          readAvailabilityAhead: (owner: AdminActor, gid: string, signal: AbortSignal) => {
            let first = true;
            return createShopifyAvailabilityHoldV3Port({
              now,
              beforeWrite: () => false,
              isCurrent: async (supplied) =>
                !signal.aborted &&
                supplied.shopifyShopId === `gid://shopify/Shop/${providerShop}` &&
                supplied.appClientId === clientId,
              credentials: {
                acquire: async () => ({
                  kind: 'usable',
                  shopDomain: 'synthetic.myshopify.com',
                  accessToken: 'synthetic-test-only',
                  accessExpiresAt: new Date('2026-10-02T00:00:00Z'),
                }),
              },
              fetchImpl: (url, init) => {
                const rounds = first ? (preCommand.availabilityAheadRounds ?? 1) : 1;
                first = false;
                return providerFetch(url, { ...init, signal }, rounds);
              },
              timeCall: publicationCall,
            }).snapshot(
              {
                shopId: owner.tenantShopId,
                installationGeneration: owner.installationGeneration,
                shopifyShopId: owner.shopId,
                appClientId: clientId,
              },
              gid,
            );
          },
        }
      : {}),
    capturePublicationPreviews: previews
      ? previews.capture
      : (owner, input) => captureSyntheticPublicationPreviews(core, owner, input),
    ...(previews ? { prefetchPublicationPreviews: previews.prefetch } : {}),
    ...(preCommand && !options.preparePublication && !release
      ? {
          preparePublication: async () => {
            effect('preparation');
            preparations++;
            return { ready: true, reason: null };
          },
        }
      : {}),
    ...(options.preparePublication ? { preparePublication: options.preparePublication } : {}),
    ...(release
      ? {
          preparePublication: async () =>
            (await release.verify())
              ? { ready: true, reason: null }
              : { ready: false, reason: 'Publication verification is unavailable. Contact support.' },
        }
      : {}),
  });
  const timings: PublicationTimingDiagnostic[] = [];
  const services = adminServices({
    appOrigin: 'https://synthetic.example',
    recordPublicationTiming: (timing) => timings.push(timing),
    authenticate: async (request, options) => {
      if (preCommand && options?.fresh) {
        for (let round = 0; round < preCommand.authenticationRounds; round++) await count('fresh exchange');
        events.push({ label: 'fresh authenticated', at: performance.now() });
        const answer = preCommand.fresh?.() ?? 'accept';
        if (answer === 'refuse') return null;
        if (answer === 'unavailable') throw new Error('Synthetic exchange failed');
        if (answer === 'no-edit') return { ...actor, canEdit: false };
      }
      const bearer = /^Bearer synthetic-identity\.([0-9]+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
      if (!tokens || bearer === undefined) return actor;
      const tokenExpiresAtMs = Number(bearer);
      if (tokenExpiresAtMs <= Date.now()) return null;
      actor = {
        ...actor,
        expiresAtMs: adminAuthorityExpiry(tokenExpiresAtMs, tokens.grantExpiresAtMs, tokens.legacy ? {} : options),
        sessionTokenExpiresAtMs: tokenExpiresAtMs,
      };
      return actor;
    },
    catalog,
    configs: {
      // Without `preCommand` the route reads nothing ahead: the pre-command decision makes the Partner read beside
      // the shop currency read, one round, so the round count does not depend on how two read chains overlap.
      ...(preCommand ? configs : { ...configs, readAhead: undefined }),
      // As production.ts: the background refresh runs while this publish request is in progress.
      async publish(...args: Parameters<typeof configs.publish>) {
        const end = release?.begin(args[0]) ?? (() => {});
        try {
          return await configs.publish(...args);
        } finally {
          end();
        }
      },
    },
  });
  const publish = (key: string, authorization = 'Bearer synthetic-identity') =>
    handleAdminRequest(
      new Request(`https://synthetic.example/api/admin/products/${productId}/config`, {
        method: 'POST',
        headers: {
          Authorization: authorization,
          Origin: 'https://synthetic.example',
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ action: 'publish', configId, draftVersion: '1' }),
      }),
      services,
      { kind: 'config', productId: `gid://shopify/Product/${productId}` },
    );
  return {
    shopId,
    configId,
    configs,
    productGid: `gid://shopify/Product/${productId}`,
    /** #466 B: the worker pass with a per-row port on this store's synthetic Shopify. */
    worker: () =>
      core.publicationAbandonment.create({
        appClientId: clientId,
        mode: 'restore',
        abandonAfterMs: 0,
        releaseWaitFlagMs: 0,
        claimStaleMs: 60_000,
        acquireToken: async () => ({
          kind: 'usable',
          shopDomain: 'synthetic.myshopify.com',
          accessToken: 'synthetic-offline-token',
          accessExpiresAt: new Date(Date.now() + 3_600_000),
        }),
        availability: ({ credentials, isCurrent }) =>
          createShopifyAvailabilityHoldV3Port({ now, credentials, isCurrent, fetchImpl: providerFetch }),
      }),
    calls,
    events,
    effects,
    preparations: () => preparations,
    /** Preview row lookups (capture's, and the read-ahead's). */
    previewRowReads: () => previewRowReads,
    rounds: () => rounds,
    status: () => status,
    /** A merchant change in Shopify: the product's status, or its removal from one sales channel. */
    setStatus: (next: string) => {
      status = next;
      version++;
    },
    unpublish: (channel: number) => {
      channels.splice(channels.indexOf(channel), 1);
      version++;
    },
    removeRegistration: () => cells.delete('registration'),
    actor: () => actor,
    session: (next: Partial<AdminActor>) => {
      actor = { ...actor, ...next };
      return actor;
    },
    /** Model session tokens (see above); the online staff grant lasts `grantMs` from now (24 h by default). */
    tokens: (model: { legacy?: boolean; grantMs?: number } = {}) => {
      tokens = { legacy: model.legacy === true, grantExpiresAtMs: Date.now() + (model.grantMs ?? 86_399_000) };
    },
    revokeGrant: () => {
      grantRevoked = true;
    },
    afterWrite: (hook: (label: string) => void) => {
      afterWrite = hook;
    },
    beforeCall: (hook: (label: string) => void) => {
      beforeCall = hook;
    },
    afterCall: (hook: (label: string) => void) => {
      afterCall = hook;
    },
    steps,
    timings,
    publish,
    setDenials: (value: number) => {
      denials = value;
    },
    /** Decide each draft with this instead (a decision on the Partner read already made, or a fresh one). */
    decide: (next: (draft: MerchantDraft) => { allowed: boolean; reason: string | null; singleProduct?: boolean }) => {
      decider = next;
    },
  };
}

export const writesSoFar = (f: Awaited<ReturnType<typeof firstPublication>>) =>
  (f.calls.get('product status write') ?? 0) + (f.calls.get('metafield write') ?? 0);
