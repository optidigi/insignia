// Shared by publication-latency*.test.mts, split so CI shards run them in parallel.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { SigningKeyLifecycle } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { PublicationTimingDiagnostic, TrackUsage } from '@insignia/observability';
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
export const latencyMs = Number(process.env.PUBLICATION_LATENCY_MS ?? 100);
export const delay = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
export const LARGEST_STEP_ROUNDS = 3;

/** Production's Admin call latency as first measured, kept as the conservative figure. */
export const VIRTUAL_CALL_MS = 350;
/** Production's later, lower measurement, used only for the diagnostic estimate. */
export const PRODUCTION_ROUND_MS = 155;
export const FIRST_PUBLICATION_ROUNDS = 18;

/**
 * With `tokens`, a request's bearer names its token's expiry, and authority is derived as auth.ts
 * does (`legacy`: ending with the token).
 */
export type Preparation = (actor: AdminActor) => Promise<{ ready: boolean; reason: string | null; resend?: true }>;
/** Shaped from staging medians at about 155 ms a serial provider round. */
export type PreCommandModel = {
  authenticationRounds: number;
  subscriptionRounds: number;
  inspectionRounds: number;
  fresh?: () => 'accept' | 'refuse' | 'no-edit' | 'unavailable';
  subscriptionFails?: () => boolean;
  inspectedWidth?: () => number;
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
    labels?: boolean;
    track?: TrackUsage;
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
  let grantRevoked = false;
  let afterWrite: ((label: string) => void) | undefined;
  let beforeCall: ((label: string) => void) | undefined;
  let afterCall: ((label: string) => void) | undefined;
  // Calls starting within half a latency of a round's first call share it, so rounds x latency is
  // the provider wait.
  let rounds = 0;
  let roundStartedAt = Number.NEGATIVE_INFINITY;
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
  let decider: ((draft: MerchantDraft) => { allowed: boolean; reason: string | null; places?: number }) | undefined;
  const decision = () => {
    if (denials > 0) {
      denials--;
      return { allowed: false, reason: 'Synthetic subscription lapsed' };
    }
    return { allowed: true, reason: null };
  };
  const effects: { label: string; at: number }[] = [];
  const effect = (label: string) => effects.push({ label, at: performance.now() });
  let previewRowReads = 0;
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
    ...(options.track ? { track: options.track } : {}),
    catalog,
    eligibility: async (_actor, draft) => {
      for (let round = 0; round < (preCommand?.subscriptionRounds ?? 1); round++) await count('subscription read');
      if (preCommand?.subscriptionFails?.()) throw new Error('Synthetic Partner read failed');
      return decider ? decider(draft) : decision();
    },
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
      // No read-ahead without `preCommand`, so the round count doesn't depend on how two read
      // chains overlap.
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
    previewRowReads: () => previewRowReads,
    rounds: () => rounds,
    removeRegistration: () => cells.delete('registration'),
    actor: () => actor,
    session: (next: Partial<AdminActor>) => {
      actor = { ...actor, ...next };
      return actor;
    },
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
    decide: (next: (draft: MerchantDraft) => { allowed: boolean; reason: string | null; places?: number }) => {
      decider = next;
    },
  };
}

export const writesSoFar = (f: Awaited<ReturnType<typeof firstPublication>>) => f.calls.get('metafield write') ?? 0;
