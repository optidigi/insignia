// Shared model of production publication latency (#436, #466, #468, owner decisions of 25 Nov 2026 and
// decision 3). Its tests are split over publication-latency*.test.mts so the web-backend CI shards
// run them in parallel; each test still builds its own durable core and synthetic store.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { SigningKeyLifecycle } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { PublicationTimingDiagnostic } from '@insignia/observability';
import { PublicationAdminError } from '@insignia/shopify';
import { adminAuthorityExpiry } from '../../../src/server/admin/auth.ts';
import type { AdminActor } from '../../../src/server/admin/contracts.ts';
import { handleAdminRequest } from '../../../src/server/admin/http.ts';
import { createInspectionGate } from '../../../src/server/admin/inspection-gate.ts';
import { createMerchantPublicationPreviews } from '../../../src/server/admin/merchant-previews.ts';
import { createPublicationAuthority, StoreNotVerifiedError } from '../../../src/server/admin/publication-authority.ts';
import { publicationCall } from '../../../src/server/admin/publication-timing.ts';
import { adminServices, createProductionConfigService } from './fixtures.mts';
import { captureSyntheticPublicationPreviews } from './publication-previews.mts';
import { SYNTHETIC_INSTALLATION_ID, syntheticStoreRelease } from './synthetic-activation.mts';

export type Remote = Parameters<DurableCore['productionActivations']['create']>[0]['remote'];

export const database = process.env.DATABASE_URL;
// Every synthetic provider call waits this long, so the request time reflects its serial provider work.
export const latencyMs = Number(process.env.PUBLICATION_LATENCY_MS ?? 100);
export const delay = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
// #468: the largest step, in serial provider rounds; see PUBLICATION_STEP_MARGIN_MS: a field's read, write and readback.
export const LARGEST_STEP_ROUNDS = 3;

/** #468: production's Admin call latency as measured in November 2026, 350 ms a call. The timing tests
 * run at it as the conservative figure; at this rate 69 serial rounds are ~24 s of provider wait. */
export const VIRTUAL_CALL_MS = 350;
/** #656: production's later, lower measurement. A first publication of 69 rounds took about 14.8 s
 * server-side, about 155 ms a serial round. Used only for the diagnostic estimate; the timing tests keep
 * VIRTUAL_CALL_MS, and the round count is what the latency test bounds. */
export const PRODUCTION_ROUND_MS = 155;
/** #656: the first publication's serial provider rounds, one of them the look at the store. */
export const FIRST_PUBLICATION_ROUNDS = 18;

/**
 * A first publication through the real admin HTTP route, merchant-config loop and PG activation coordinator.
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
    preCommand?: PreCommandModel;
    /** Editor labels on the draft, as a merchant's saved draft carries them. The immutable revision
     * publish decides on after its command has none. */
    labels?: boolean;
    /** The activation under test, in place of one on this model's own remote double and fixed clock. */
    compose?: (store: {
      shopId: string;
      providerShop: string;
      appId: string;
      count: (label: string) => Promise<void>;
    }) => Promise<ReturnType<DurableCore['productionActivations']['create']>>;
  } = {},
) {
  const preCommand = options.preCommand;
  const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const shopId = randomUUID();
  const configId = randomUUID();
  const appId = '99999001';
  const productId = '42';
  const providerShop = String(BigInt(`0x${shopId.replaceAll('-', '').slice(0, 15)}`));
  await core.transactions.run(async (tx) => {
    await core.tenants.createShop(tx, {
      shopId,
      shopDomain: `s${shopId.replaceAll('-', '')}.myshopify.com`,
      shopifyShopId: providerShop,
      externalInstallationId: SYNTHETIC_INSTALLATION_ID,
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
  const authority = createPublicationAuthority({
    sessions: { active: async () => {}, grant: () => ({}) as never },
    async observe() {
      const observedAt = new Date(Date.now());
      await count('store read');
      return syntheticStoreRelease(shopId, observedAt);
    },
  });
  const composed = await options.compose?.({
    shopId,
    providerShop,
    appId,
    count,
  });
  const own = core.productionActivations.create({
    appId,
    remote,
    readiness: { storeRelease: () => authority.observed(actor), currentDay: () => 20727 },
    now: () => new Date(Date.now()),
    maxObservationAgeMs: 30_000,
    beforeWrite: () => authorityFresh(),
  });
  const activation = composed ?? own;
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
  // As production.ts: each advance first has the store verified; a composed activation does so itself.
  const storeChecked =
    <A extends unknown[], R>(advance: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (!composed && !(await authority.verify(actor))) throw new StoreNotVerifiedError();
      return advance(...args);
    };
  const measured = {
    ...activation,
    advance: step('activation', storeChecked(activation.advance)),
    publications: {
      ...activation.publications,
      advance: step('publication', storeChecked(activation.publications.advance)),
    },
  };
  let actor: AdminActor = {
    shop: `s${shopId.replaceAll('-', '')}.myshopify.com`,
    shopId: `gid://shopify/Shop/${providerShop}`,
    tenantShopId: shopId,
    installationGeneration: '1',
    installationId: SYNTHETIC_INSTALLATION_ID,
    staffId: 'synthetic-staff',
    sessionId: 'synthetic-session',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
  };
  // The session part of the write gate (`actor.expiresAtMs`), checked before every write.
  const authorityFresh = () => authority.mayWrite(actor);
  const catalog = {
    get: async (_actor: unknown, gid: string) => {
      await count('product read');
      return gid === `gid://shopify/Product/${productId}`
        ? { id: gid, title: 'Synthetic admin shirt', status: 'ACTIVE' as const, imageUrl: null, variants: [] }
        : null;
    },
    shopCurrency: async () => {
      await count('shop currency read');
      return 'USD';
    },
  };
  let denials = 0;
  // A decision per draft, in place of the default (allowed unless a denial is queued).
  let decider: ((draft: MerchantDraft) => { allowed: boolean; reason: string | null; places?: number }) | undefined;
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
    capturePublicationPreviews: previews
      ? previews.capture
      : (owner, input) => captureSyntheticPublicationPreviews(core, owner, input),
    ...(previews ? { prefetchPublicationPreviews: previews.prefetch } : {}),
    preparePublication:
      options.preparePublication ??
      (async (owner) => {
        effect('preparation');
        preparations++;
        return (await authority.verify(owner))
          ? { ready: true, reason: null }
          : { ready: false, reason: 'Publication verification is unavailable. Contact support.' };
      }),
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
    calls,
    events,
    effects,
    preparations: () => preparations,
    /** Preview row lookups (capture's, and the read-ahead's). */
    previewRowReads: () => previewRowReads,
    rounds: () => rounds,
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
    decide: (next: (draft: MerchantDraft) => { allowed: boolean; reason: string | null; places?: number }) => {
      decider = next;
    },
  };
}

export const writesSoFar = (f: Awaited<ReturnType<typeof firstPublication>>) => f.calls.get('metafield write') ?? 0;
