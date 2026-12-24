import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { ExpectedFunctionBuild, FunctionArtifactIdentity } from '@insignia/application';
import { SigningKeyLifecycle } from '@insignia/application';
import { MerchantDraftSchema, type SelectedProductSetup, SelectedProductSetupSchema } from '@insignia/contracts';
import {
  CONFIG_DRAFT_STORAGE_VERSION,
  createDurableCore,
  type DurableCore,
  type LivePriceUse,
  reportPoolClientErrors,
  revisionContentHash,
  sha256CanonicalJson,
} from '@insignia/database';
import { createShopifyAvailabilityHoldV3Port } from '@insignia/shopify';
import { Pool } from 'pg';
import { importPlacementMethods } from '../../../../frontend/admin/src/islands/selected-method-choices.ts';
import {
  applyMethodImport,
  bindNewProductCells,
} from '../../../../frontend/admin/src/islands/selected-product-bindings.ts';
import {
  copyPlacementSetup,
  type MethodLinks,
} from '../../../../frontend/admin/src/placement/placement-setup-copy.mts';
import { createMethodLibrary } from '../../src/server/admin/methods.ts';
import { createServerActivationReadiness } from '../../src/server/admin/release-evidence.ts';
import { reconcileIncomingSelectedSetup } from '../../src/server/selected-method-reconciliation.ts';
import { selectedProductDraft } from '../../src/server/selected-product.ts';
import { adminActor, createProductionConfigService, required } from './support/fixtures.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';

const database = process.env.DATABASE_URL;
const STRESS = (process.env.LIVE_PRICE_STRESS ?? '').split(',').filter(Boolean).map(Number);
const now = () => new Date('2026-10-01T12:00:00.000Z');
const day = 20727;
type Remote = Parameters<DurableCore['productionPublications']['create']>[0]['remote'];
type Shape = { views: number; placements: number; sizes: number; methods: number };
const small: Shape = { views: 1, placements: 1, sizes: 2, methods: 1 };
const large: Shape = { views: 4, placements: 2, sizes: 4, methods: 6 };
const field = (value: string, source: 'catalog' | 'product' = 'catalog') => ({ value, source });

/** `own`: every size its own price, the whole method its own price, or only the first size. */
function setup(productId: string, catalogIds: string[], amount: string, shape: Shape, own?: 'method' | 'one-size') {
  const image = (view: number) => ({
    id: `image_${productId}${view}`,
    url: `https://cdn.shopify.com/${productId}-${view}.jpg`,
    width: 1000,
    height: 1200,
    alt: '',
  });
  const views = Array.from({ length: shape.views }, (_, index) => index);
  const locals = Array.from({ length: shape.methods }, (_, index) => `print${index || ''}`);
  const pricing = own === 'one-size' ? 'product' : 'fixed';
  const price = own === 'method' ? '9.00' : amount;
  return SelectedProductSetupSchema.parse({
    version: 'selected-product-setup-v1',
    methodBindings: Object.fromEntries(
      locals.map((id, index) => [
        id,
        {
          catalogMethodId: required(catalogIds[index % catalogIds.length]),
          observedVersion: '1',
          name: field('Print'),
          explanation: field('Global'),
          translations: {},
          prices:
            own === 'one-size'
              ? { '["place0_0","size0"]': field('9.00', 'product'), '["place0_0","size1"]': field(amount) }
              : { default: field(price, own === 'method' ? 'product' : 'catalog') },
          review: null,
        },
      ]),
    ),
    product: {
      id: `gid://shopify/Product/${productId}`,
      title: 'Shirt',
      images: views.map(image),
      methods: locals.map((id) => ({
        id,
        name: 'Print',
        explanation: 'Global',
        pricing,
        amount: pricing === 'fixed' ? price : '',
      })),
      views: views.map((view) => ({
        id: `view${view}`,
        name: `View ${view}`,
        imageUrl: image(view).url,
        imageWidth: 1000,
        imageHeight: 1200,
        placements: Array.from({ length: shape.placements }, (_, placement) => ({
          id: `place${view}_${placement}`,
          name: `Place ${placement}`,
          rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
          widthCm: '10',
          heightCm: '12',
          methodIds: locals,
          logoLaterAllowed: true,
          sizes: Array.from({ length: shape.sizes }, (_, size) => ({
            id: `size${size}`,
            name: `Size ${size}`,
            widthPercent: String(20 + size * 10),
            prices: own === 'one-size' ? { print: size ? amount : '9.00' } : {},
          })),
        })),
      })),
    },
  });
}

async function shop() {
  const shopId = randomUUID();
  const pool = new Pool({ connectionString: database, max: 8, application_name: shopId });
  const core = createDurableCore(pool);
  const providerShop = String(BigInt(`0x${shopId.replaceAll('-', '').slice(0, 12)}`));
  const appId = '99999001';
  const clientId = 'a'.repeat(32);
  const actor = adminActor({
    tenantShopId: shopId,
    shop: `s${shopId.replaceAll('-', '')}.myshopify.com`,
    shopId: `gid://shopify/Shop/${providerShop}`,
    expiresAtMs: Date.now() + 3_600_000,
  });
  await core.transactions.run((tx) =>
    core.tenants.createShop(tx, { shopId, shopDomain: actor.shop, shopifyShopId: providerShop }),
  );
  const scope = required(await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' }));
  const lifecycle = new SigningKeyLifecycle(core.signingKeys, { currentKeyId: 'w', keys: { w: Buffer.alloc(32, 1) } });
  await lifecycle.createPending({ scope, keyId: 7, firstDay: 20000, lastDay: 30000, seed: Buffer.alloc(32, 2) });
  await lifecycle.activate(scope, 7);

  // Shopify: the fields, the product status, and every write to them.
  const cells = new Map<string, NonNullable<Awaited<ReturnType<Remote['read']>>>>();
  const status = new Map<string, { value: string; version: number }>();
  const provider = {
    writes: 0,
    down: false,
    /** The session ends as soon as a product goes off sale, so its publish stops there. */
    endOffSale: false,
    downOnceLive: '',
    beforeWrite: undefined as undefined | ((field: string) => Promise<void>),
  };
  const cell = (target: { field: string; productId?: string }) =>
    target.field === 'public_config' ? target.field : `${target.field}:${target.productId}`;
  const remote: Remote = {
    read: async (target) => {
      if (provider.down) throw new Error('Synthetic outage');
      return cells.get(cell(target)) ?? null;
    },
    set: async (target) => {
      await provider.beforeWrite?.(target.field);
      assert.equal(cells.get(cell(target))?.compareDigest ?? null, target.compareDigest);
      provider.writes++;
      const observed = {
        ownerId: target.productId ?? target.shopifyShopId,
        namespace: `app--${appId}`,
        key: `insignia_${target.field}_v2`,
        type: target.field === 'public_config' ? 'json' : 'single_line_text_field',
        value: target.value,
        compareDigest: createHash('sha256').update(target.value).digest('hex'),
      };
      cells.set(cell(target), observed);
      return { observed };
    },
  };
  const statusOf = (id: string) => status.get(id) ?? { value: 'ACTIVE', version: 0 };
  const node = (id: string) => ({
    __typename: 'Product',
    id,
    status: statusOf(id).value,
    updatedAt: `2026-10-01T11:00:${String(statusOf(id).version).padStart(2, '0')}.000Z`,
    publishedAt: null,
    onlineStoreUrl: null,
    resourcePublications: { nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false } },
  });
  const availability = createShopifyAvailabilityHoldV3Port({
    now,
    isCurrent: async () => true,
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-test-only',
        accessExpiresAt: new Date('2026-10-02T00:00:00Z'),
      }),
    },
    fetchImpl: async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.startsWith('mutation')) {
        const { id, status: value } = variables.product;
        status.set(id, { value, version: statusOf(id).version + 1 });
        provider.writes++;
        if (provider.endOffSale && value === 'DRAFT') actor.expiresAtMs = Date.now() + 3000;
        return Response.json({ data: { productUpdate: { product: node(id), userErrors: [] } } });
      }
      const id = Object.values(variables).find((item) => String(item).includes('/Product/'));
      return Response.json({
        data: {
          shop: { id: actor.shopId },
          currentAppInstallation: {
            app: { apiKey: clientId },
            accessScopes: [{ handle: 'read_products' }, { handle: 'write_products' }, { handle: 'read_publications' }],
          },
          node: node(String(id)),
        },
      });
    },
  });
  const object = (kind: 'transform' | 'validation'): FunctionArtifactIdentity => ({
    functionId: `gid://shopify/ShopifyFunction/${kind === 'transform' ? '1' : '2'}`,
    handle: `synthetic-${kind}`,
    apiType: kind === 'transform' ? 'cart_transform' : 'cart_checkout_validation',
    apiVersion: '2026-07',
    inputQuerySha256: 'b'.repeat(64),
    wasmSha256: 'c'.repeat(64),
  });
  const artifact = { shopId, installationGeneration: '1', appClientId: clientId };
  const build: ExpectedFunctionBuild = {
    ...artifact,
    schemaVersion: 1,
    sourceCommit: 'd'.repeat(40),
    appVersionRef: 'synthetic-release',
    devPreviewRef: null,
    transform: object('transform'),
    validation: object('validation'),
  };
  const strip = ({ wasmSha256: _wasm, ...rest }: FunctionArtifactIdentity) => rest;
  const activation = core.productionActivations.create({
    appId,
    appClientId: clientId,
    remote,
    availability,
    readiness: createServerActivationReadiness(
      {
        expectedBuild: { read: async () => build },
        observeFunctions: async () => {
          // An outage that starts when the version is live, before the product is put back on sale.
          if (
            provider.downOnceLive &&
            (await core.configs.getByProduct(shopId, provider.downOnceLive))?.effectiveRevisionId
          )
            throw new Error('Synthetic outage');
          return {
            transform: 'present',
            validation: 'present',
            observation: {
              ...artifact,
              observedAt: now().toISOString(),
              transform: strip(build.transform),
              validation: strip(build.validation),
            },
          };
        },
        currentDay: () => day,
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
    ),
    now,
    maxObservationAgeMs: 1000,
  });
  const photos = new Map<string, SelectedProductSetup['product']['images']>();
  const currency = { value: 'USD' };
  const configs = createProductionConfigService({
    core,
    catalog: {
      get: async (_actor: unknown, id: string) => ({
        id,
        title: 'Shirt',
        status: statusOf(id).value,
        imageUrl: null,
        variants: [],
        images: photos.get(id) ?? [],
        imagesTruncated: false,
      }),
      shopCurrency: async () => currency.value,
    },
    eligibility: async () => ({ allowed: true, reason: null }),
    publication: () => activation.publications,
    activation: () => activation,
    capturePublicationPreviews: (
      staff: Parameters<typeof captureSyntheticPublicationPreviews>[1],
      input: Parameters<typeof captureSyntheticPublicationPreviews>[2],
    ) => captureSyntheticPublicationPreviews(core, staff, input),
  } as unknown as Parameters<typeof createProductionConfigService>[0]);
  // How long the new part of a save takes, apart from the drafts it already rewrote.
  const timed: Record<string, number> = {};
  const timing =
    <I extends unknown[], O>(run: (...input: I) => Promise<O>, step: string) =>
    async (...input: I) => {
      const from = performance.now();
      try {
        return await run(...input);
      } finally {
        timed[step] = Math.round((timed[step] ?? 0) + performance.now() - from);
      }
    };
  /** What the last save of a price did. */
  let lastUse: LivePriceUse | undefined;
  const methodCore: DurableCore = {
    ...core,
    livePrices: {
      ...core.livePrices,
      saveDrafts: timing(core.livePrices.saveDrafts, 'drafts'),
      save: timing(async (...input: Parameters<typeof core.livePrices.save>) => {
        lastUse = await core.livePrices.save(...input);
        return lastUse;
      }, 'versions'),
    },
  };
  const methods = createMethodLibrary(methodCore, { currency: async () => currency.value });
  const gid = (productId: string) => `gid://shopify/Product/${productId}`;
  const config = async (productId: string) => required(await core.configs.getByProduct(shopId, productId));
  const live = async (productId: string) => {
    const found = await core.acceptedQuotes.getEffective(shopId, productId);
    return found
      ? {
          ...found,
          prices: found.config.pricingRules.map((rule) =>
            rule.rate.kind === 'fixed' ? rule.rate.amount.shopDecimal : rule.rate.kind,
          ),
        }
      : null;
  };
  return {
    pool,
    core,
    actor,
    shopId,
    provider,
    timed,
    cells,
    status: (productId: string) => statusOf(gid(productId)).value,
    currency,
    configs,
    methods,
    activation,
    availability,
    config,
    live,
    view: async (productId: string) => required((await configs.read(actor, gid(productId))).config),
    async method(id: string, amount: string, version: string | null, more: object = {}) {
      const save = required(methods.saveConfiguration);
      lastUse = undefined;
      const saved = await save(
        actor,
        {
          id,
          name: 'Print',
          explanation: 'Global',
          pricing: 'fixed',
          amount,
          assignment: 'manual',
          productIds: [],
          tags: [],
          tagMatch: 'any',
          ...more,
        },
        version,
        randomUUID(),
      );
      return { ...saved, live: lastUse };
    },
    async draft(productId: string, value: SelectedProductSetup) {
      photos.set(gid(productId), value.product.images);
      const blank = MerchantDraftSchema.parse({
        version: 'm5-merchant-draft-v1',
        mode: 'required',
        shopCurrency: currency.value,
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
        geometry: {},
      });
      const draftValue = selectedProductDraft(
        await core.transactions.run((tx) =>
          reconcileIncomingSelectedSetup(core, tx, { tenantShopId: shopId }, value, currency.value),
        ),
        blank,
      );
      const existing = await core.configs.getByProduct(shopId, productId);
      await core.transactions.run(async (tx) => {
        if (existing)
          await core.configs.updateDraft(tx, {
            shopId,
            configId: existing.configId,
            expectedVersion: existing.draftVersion,
            schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
            draftValue,
          });
        else
          await core.configs.createConfig(tx, {
            shopId,
            configId: randomUUID(),
            externalProductId: productId,
            draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
            draftValue,
          });
      });
    },
    async publish(productId: string, more: { takeOff?: boolean; key?: string; draftVersion?: string } = {}) {
      const record = await config(productId);
      return configs.publish(actor, gid(productId), {
        configId: record.configId,
        draftVersion: more.draftVersion ?? record.draftVersion,
        idempotencyKey: more.key ?? `publish-${randomUUID()}`,
        authority: sha256CanonicalJson(
          required(await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' })),
        ),
        ...(more.takeOff ? { takeOff: true } : {}),
      } as Parameters<typeof configs.publish>[2]);
    },
  };
}
const active = (outcome: { kind: string; state?: string }) => {
  assert.equal(outcome.kind, 'accepted', JSON.stringify(outcome));
  assert.equal(outcome.state, 'ACTIVE', JSON.stringify(outcome));
};

const liveOf = (outcome: { kind: string; live?: object }) => {
  assert.equal(outcome.kind, 'saved');
  return outcome.live;
};

test('one price, its whole life: save, publish, save, take off, publish, save, all through the real guards', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('111', setup('111', [id], '5.00', small));
    active(await s.publish('111'));
    const first = required(await s.live('111'));
    assert.deepEqual(first.prices, ['5.00', '5.00']);
    const fields = JSON.stringify([...s.cells]);
    const writes = s.provider.writes;

    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 1, own: 0 });
    const second = required(await s.live('111'));
    assert.deepEqual(second.prices, ['6.00', '6.00']);
    assert.notEqual(second.config.revisionId, first.config.revisionId);
    // Nothing but prices, the identity and the hash of them differs.
    const strip = (value: typeof first) => ({
      ...value.config,
      revisionId: '',
      revisionContentHash: '',
      pricingRules: value.config.pricingRules.map((rule) => ({ ...rule, rate: null })),
    });
    assert.deepEqual(strip(second), strip(first));
    const geometry = async (revision: string) => (await s.core.configs.getRevisionGeometry(s.shopId, revision))?.value;
    assert.deepEqual(await geometry(second.config.revisionId), await geometry(first.config.revisionId));
    const previews = async (revisionId: string) =>
      (
        await s.core.merchantPreviews.getForRevision(
          { shopId: s.shopId, installationGeneration: '1' },
          { productId: '111', revisionId },
        )
      ).map((row) => row.assetId);
    assert.equal((await previews(first.config.revisionId)).length, 1);
    assert.deepEqual(await previews(second.config.revisionId), await previews(first.config.revisionId));
    // Shopify was not written to, and the product was never taken off sale.
    assert.equal(s.provider.writes, writes);
    assert.equal(JSON.stringify([...s.cells]), fields);
    // The product does not look changed.
    const view = await s.view('111');
    assert.equal(view.publication.state, 'ACTIVE');
    assert.equal(view.publication.sourceDraftVersion, view.draftVersion);
    assert.equal(view.publishedSetup?.product.methods[0]?.amount, '6.00');

    active(await s.publish('111'));
    assert.deepEqual(required(await s.live('111')).prices, ['6.00', '6.00']);
    await s.method(id, '7.00', '2');
    await s.method(id, '7.50', '3');
    assert.deepEqual(required(await s.live('111')).prices, ['7.50', '7.50']);
    active(await s.publish('111', { takeOff: true }));
    assert.equal(await s.live('111'), null);
    assert.equal(s.status('111'), 'ACTIVE');
    // Off: nothing is live, so nothing changes, but the draft has the price for the next publish.
    assert.deepEqual(liveOf(await s.method(id, '8.00', '4')), { changed: 0, own: 0 });
    assert.equal(await s.live('111'), null);
    active(await s.publish('111'));
    assert.deepEqual(required(await s.live('111')).prices, ['8.00', '8.00']);
    await s.method(id, '8.50', '5');
    assert.deepEqual(required(await s.live('111')).prices, ['8.50', '8.50']);
    active(await s.publish('111', { takeOff: true }));
    assert.equal(s.status('111'), 'ACTIVE');
  } finally {
    await s.core.close();
  }
});

const fence = async (s: Awaited<ReturnType<typeof shop>>, found: NonNullable<Awaited<ReturnType<typeof s.live>>>) => {
  const scope = required(
    await s.core.tenants.getActiveAuthorizationScope({ shopId: s.shopId, installationGeneration: '1' }),
  );
  const reached = new Error('reached signing');
  try {
    await s.core.acceptedQuotes.accept(
      {
        shopId: s.shopId,
        installationGeneration: '1',
        authorizationGeneration: scope.authorizationGeneration,
        authorizationEpoch: scope.authorizationEpoch,
        idempotencyKey: randomUUID(),
        requestDigest: 'a'.repeat(64),
        effectiveRevisions: [
          {
            configId: found.configId,
            operationId: found.operationId,
            productId: found.config.productId,
            revisionId: found.config.revisionId,
            contentHash: found.config.revisionContentHash,
          },
        ],
      } as Parameters<typeof s.core.acceptedQuotes.accept>[0],
      async () => {
        throw reached;
      },
    );
  } catch (error) {
    return error === reached ? 'signs' : String(error);
  }
  return 'accepted';
};

test('which products change: the live version decides, own prices and drafts stay, and the counts are right', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    const other = randomUUID();
    await s.method(id, '5.00', null);
    await s.method(other, '5.00', null);
    await s.draft('201', setup('201', [id], '5.00', small));
    await s.draft('202', setup('202', [id], '5.00', small, 'method'));
    await s.draft('203', setup('203', [id], '5.00', small, 'one-size'));
    await s.draft('204', setup('204', [id], '5.00', small));
    await s.draft('205', setup('205', [other], '5.00', small));
    await s.draft('206', setup('206', [id], '5.00', small));
    for (const product of ['201', '202', '203', '204', '205']) active(await s.publish(product));
    // 204: the draft has another method now, the shop still has this one. 206 was never published.
    await s.draft('204', setup('204', [other], '5.00', small));
    // 201: an unfinished edit.
    const edited = structuredClone(setup('201', [id], '5.00', small));
    required(required(edited.product.views[0]).placements[0]).name = 'Unfinished';
    await s.draft('201', edited);
    const before = required(await s.live('201'));

    // What the page says before the save is what the save does.
    assert.deepEqual(await s.methods.livePrices?.(s.actor, id), { changed: 3, own: 1 });
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 3, own: 1 });
    assert.deepEqual(required(await s.live('201')).prices, ['6.00', '6.00']);
    const view = await s.view('201');
    assert.equal(view.publishedSetup?.product.views[0]?.placements[0]?.name, 'Place 0');
    assert.notEqual(view.publication.sourceDraftVersion, view.draftVersion, 'the unfinished edit still shows');
    assert.deepEqual(required(await s.live('202')).prices, ['9.00', '9.00']);
    assert.deepEqual(required(await s.live('203')).prices.sort(), ['6.00', '9.00']);
    assert.deepEqual(required(await s.live('204')).prices, ['6.00', '6.00']);
    assert.deepEqual(required(await s.live('205')).prices, ['5.00', '5.00']);
    assert.equal(await s.live('206'), null);

    // Old version: refused at the real fence. New version: signs.
    assert.match(await fence(s, before), /effective|revision|REVIEW/i);
    assert.equal(await fence(s, required(await s.live('201'))), 'signs');

    // Only the name: nothing live moves.
    const named = await s.method(id, '6.00', '2', { name: 'Printing' });
    assert.equal(liveOf(named), undefined);
    // Name and price together: the price goes live, the name waits for a publish.
    assert.deepEqual(liveOf(await s.method(id, '6.50', '3', { name: 'Printing on fabric' })), { changed: 3, own: 1 });
    const now203 = await s.view('201');
    assert.equal(now203.publishedSetup?.product.methods[0]?.name, 'Print');
    assert.equal(now203.publishedSetup?.product.methods[0]?.amount, '6.50');

    // Fixed to product-specific changes nothing live; back to fixed puts the price in the shop.
    assert.equal(liveOf(await s.method(id, '', '4', { pricing: 'product' })), undefined);
    assert.deepEqual(required(await s.live('204')).prices, ['6.50', '6.50']);
    assert.deepEqual(liveOf(await s.method(id, '7.00', '5')), { changed: 3, own: 1 });
    assert.deepEqual(required(await s.live('204')).prices, ['7.00', '7.00']);
  } finally {
    await s.core.close();
  }
});

/** As the editor saves it: every size has its own price record, also when the method has one price. */
function withSizePrices(value: SelectedProductSetup): SelectedProductSetup {
  const next = structuredClone(value);
  for (const placement of next.product.views.flatMap((view) => view.placements))
    for (const size of placement.sizes)
      for (const [id, binding] of Object.entries(next.methodBindings)) {
        const amount = required(binding.prices.default).value;
        binding.prices[JSON.stringify([placement.id, size.id])] = field(amount);
        size.prices[id] = amount;
      }
  return SelectedProductSetupSchema.parse(next);
}

test('after a new method price the editor finds nothing to publish, and still finds an own edit', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    const saved = withSizePrices(setup('601', [id], '5.00', small));
    await s.draft('601', saved);
    active(await s.publish('601'));
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 1, own: 0 });
    assert.deepEqual(required(await s.live('601')).prices, ['6.00', '6.00']);
    const view = await s.view('601');
    // The editor says "Published" when these are the same.
    assert.deepEqual(MerchantDraftSchema.parse(view.draft).selectedSetup?.product, view.publishedSetup?.product);
    assert.equal(view.publication.sourceDraftVersion, view.draftVersion);

    const edited = structuredClone(saved);
    required(required(edited.product.views[0]).placements[0]).name = 'Unfinished';
    await s.draft('601', edited);
    await s.method(id, '7.00', '2');
    const changed = await s.view('601');
    const draft = required(MerchantDraftSchema.parse(changed.draft).selectedSetup).product;
    assert.notDeepEqual(draft, changed.publishedSetup?.product);
    required(required(draft.views[0]).placements[0]).name = 'Place 0';
    assert.deepEqual(draft, changed.publishedSetup?.product, 'only the own edit differs');

    // One own price for the whole method, with a size added after it was set.
    await s.draft('602', withSizePrices(setup('602', [id], '7.00', small, 'method')));
    active(await s.publish('602'));
    assert.deepEqual(liveOf(await s.method(id, '8.00', '3')), { changed: 1, own: 1 });
    const own = await s.view('602');
    assert.deepEqual(required(await s.live('602')).prices, ['9.00', '9.00']);
    assert.deepEqual(MerchantDraftSchema.parse(own.draft).selectedSetup?.product, own.publishedSetup?.product);
  } finally {
    await s.core.close();
  }
});

test('a product that uses the method price again follows it: draft, live and the next publish', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    for (const [index, own] of (['method', 'one-size'] as const).entries()) {
      const productId = `70${index}`;
      const version = index * 3 + 1;
      const amount = index ? '7.00' : '5.00';
      const before = setup(productId, [id], amount, small, own);
      // As with one own price that later became a price per size.
      if (own === 'one-size') required(before.methodBindings.print).prices.default = field('9.00', 'product');
      await s.draft(productId, before);
      active(await s.publish(productId));
      assert.ok(required(await s.live(productId)).prices.includes('9.00'));

      const { product, methodBindings } = required(
        MerchantDraftSchema.parse((await s.view(productId)).draft).selectedSetup,
      );
      const placement = required(required(product.views[0]).placements[0]);
      const change = structuredClone({ methodIds: placement.methodIds, sizes: placement.sizes });
      const choices = structuredClone(product.methods);
      if (own === 'method') required(choices[0]).amount = amount;
      else required(change.sizes[0]).prices.print = amount;
      const target = own === 'method' ? { methodId: 'print' } : { methodId: 'print', sizeId: 'size0' };
      const next = importPlacementMethods(product, change.methodIds, choices, own === 'method' ? ['print'] : []);
      Object.assign(required(required(next.views[0]).placements[0]), change);
      const used = SelectedProductSetupSchema.parse({
        version: 'selected-product-setup-v1',
        product: next,
        methodBindings: applyMethodImport({
          bindings: methodBindings,
          product,
          placementId: placement.id,
          change,
          choices,
          editedIds: own === 'method' ? ['print'] : [],
          editedCells: own === 'method' ? [] : [{ methodId: 'print', sizeId: 'size0' }],
          followed: [target],
          catalog: [],
          currency: 'USD',
        }),
      });
      await s.draft(productId, used);
      const inEditor = async () =>
        MerchantDraftSchema.parse((await s.view(productId)).draft).selectedSetup?.product.methods[0];
      const { pricing, amount: shown } = required(await inEditor());
      assert.deepEqual({ pricing, shown }, { pricing: 'fixed', shown: amount });

      // Saved, not published yet: the draft follows, the shop keeps the own price.
      await s.method(id, '6.00', String(version));
      assert.equal((await inEditor())?.amount, '6.00');
      assert.ok(required(await s.live(productId)).prices.includes('9.00'));
      active(await s.publish(productId));
      assert.deepEqual(required(await s.live(productId)).prices, ['6.00', '6.00']);
      await s.method(id, '6.50', String(version + 1));
      assert.deepEqual(required(await s.live(productId)).prices, ['6.50', '6.50']);
      assert.equal((await inEditor())?.amount, '6.50');
      active(await s.publish(productId));
      assert.deepEqual(required(await s.live(productId)).prices, ['6.50', '6.50']);
      await s.method(id, '7.00', String(version + 2));
    }
  } finally {
    await s.core.close();
  }
});

test('an old own size price does not come back where a method with one price is turned on again', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '3.50', null);
    // Two placements with an own price each, as after a price per size.
    const start = setup('801', [id], '3.50', { views: 1, placements: 2, sizes: 1, methods: 1 });
    Object.assign(required(start.product.methods[0]), { pricing: 'product', amount: '' });
    const own = field('8.00', 'product');
    required(start.methodBindings.print).prices = {
      default: field('3.50'),
      '["place0_0","size0"]': own,
      '["place0_1","size0"]': own,
    };
    const [a, b] = required(start.product.views[0]).placements;
    assert.ok(a && b);
    for (const placement of [a, b]) required(placement.sizes[0]).prices = { print: '8.00' };
    b.methodIds = [];
    await s.draft('801', start);
    const saved = async () => required(MerchantDraftSchema.parse((await s.view('801')).draft).selectedSetup);
    /** As the editor does it: every change of the product goes through `bindNewProductCells`. */
    const edit = async (product: SelectedProductSetup['product'], bindings: SelectedProductSetup['methodBindings']) => {
      const next = bindNewProductCells(product, bindings);
      await s.draft(
        '801',
        SelectedProductSetupSchema.parse({
          version: 'selected-product-setup-v1',
          product: next.product,
          methodBindings: next.bindings,
        }),
      );
    };

    const before = await saved();
    const used = structuredClone(before.product);
    const place = required(required(used.views[0]).placements[0]);
    required(place.sizes[0]).prices.print = '3.50';
    const target = { methodId: 'print', sizeId: 'size0' };
    await edit(
      used,
      applyMethodImport({
        bindings: before.methodBindings,
        product: before.product,
        placementId: a.id,
        change: { methodIds: place.methodIds, sizes: place.sizes },
        choices: before.product.methods,
        editedIds: [],
        editedCells: [target],
        followed: [target],
        catalog: [],
        currency: 'USD',
      }),
    );
    const one = await saved();
    assert.equal(one.product.methods[0]?.pricing, 'fixed');
    assert.equal(one.product.methods[0]?.amount, '3.50', 'the window shows one price');

    const on = structuredClone(one.product);
    required(required(on.views[0]).placements[1]).methodIds = ['print'];
    await edit(on, one.methodBindings);
    const after = await saved();
    assert.equal(after.product.methods[0]?.pricing, 'fixed');
    assert.equal(after.product.methods[0]?.amount, '3.50');
    active(await s.publish('801'));
    assert.deepEqual(required(await s.live('801')).prices, ['3.50', '3.50']);
    await s.method(id, '4.00', '1');
    assert.deepEqual(required(await s.live('801')).prices, ['4.00', '4.00']);
    assert.equal((await saved()).product.methods[0]?.amount, '4.00');
  } finally {
    await s.core.close();
  }
});

test('wrong amounts, another currency, and two staff at once', { skip: !database }, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '6.00', null);
    await s.draft('301', setup('301', [id], '6.00', small));
    active(await s.publish('301'));
    for (const bad of ['', '-1.00', '1e3', '99999999999999999999.00', 'abc'])
      await assert.rejects(async () => s.method(id, bad, '1'), `${bad} must be refused`);
    assert.deepEqual(required(await s.live('301')).prices, ['6.00', '6.00']);
    await s.method(id, '60.00', '1');
    assert.deepEqual(required(await s.live('301')).prices, ['60.00', '60.00']);
    await s.method(id, '6.00', '2');
    assert.deepEqual(required(await s.live('301')).prices, ['6.00', '6.00']);
    await s.method(id, '0.00', '3');
    assert.deepEqual(required(await s.live('301')).prices, ['0.00', '0.00']);

    const both = await Promise.all([s.method(id, '7.00', '4'), s.method(id, '8.00', '4')]);
    assert.deepEqual(both.map((outcome) => outcome.kind).sort(), ['conflict', 'saved']);
    const winner = both[0]?.kind === 'saved' ? '7.00' : '8.00';
    assert.deepEqual(required(await s.live('301')).prices, [winner, winner]);

    s.currency.value = 'EUR';
    await s.method(id, '9.00', '5');
    assert.deepEqual(required(await s.live('301')).prices, [winner, winner], 'a price in another currency stays out');
  } finally {
    await s.core.close();
  }
});

/** Whether a statement of this shop waits for a lock. */
const lockWaits = async (s: Awaited<ReturnType<typeof shop>>) =>
  !!(
    await s.pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [
      s.shopId,
    ])
  ).rows.length;

test('a price saved while a product is published or taken off waits, and is live when that ends', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('401', setup('401', [id], '5.00', small));
    active(await s.publish('401'));
    // During a publish, after its version was frozen.
    // The publish holds the shop's lock during a write, so the save queues and runs between two of its steps.
    let during: Promise<unknown> = Promise.resolve();
    const save = (amount: string, version: string) => {
      s.provider.beforeWrite = async () => {
        s.provider.beforeWrite = undefined;
        during = s.method(id, amount, version).then(liveOf);
        for (let turn = 0; !(await lockWaits(s)); turn++) {
          assert.ok(turn < 500, 'the save never reached the lock');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
    };
    save('6.00', '1');
    active(await s.publish('401'));
    assert.deepEqual(await during, { changed: 1, own: 0 });
    assert.deepEqual(required(await s.live('401')).prices, ['6.00', '6.00']);
    assert.equal(s.status('401'), 'ACTIVE');

    // During a take-off: it wins, nothing is live.
    save('7.00', '2');
    active(await s.publish('401', { takeOff: true }));
    assert.deepEqual(await during, { changed: 1, own: 0 });
    assert.equal(await s.live('401'), null);
    assert.equal(s.status('401'), 'ACTIVE');
    active(await s.publish('401'));
    assert.deepEqual(required(await s.live('401')).prices, ['7.00', '7.00']);

    // First publish: Shopify fails when the product goes back on sale: the new version is live, the product is still off sale.
    await s.draft('402', setup('402', [id], '7.00', small));
    const key = `publish-${randomUUID()}`;
    const draftVersion = (await s.config('402')).draftVersion;
    s.provider.downOnceLive = '402';
    const stuck402 = await s.publish('402', { key, draftVersion });
    assert.equal(stuck402.kind === 'accepted' && stuck402.state !== 'ACTIVE', true, JSON.stringify(stuck402));
    assert.equal(s.status('402'), 'DRAFT');
    assert.deepEqual(liveOf(await s.method(id, '8.00', '3')), { changed: 2, own: 0 });
    s.provider.downOnceLive = '';
    let again = await s.publish('402', { key, draftVersion });
    for (let turn = 0; turn < 3 && again.kind === 'accepted' && again.state !== 'ACTIVE'; turn++)
      again = await s.publish('402', { key, draftVersion });
    active(again);
    assert.equal(s.status('402'), 'ACTIVE');
    assert.deepEqual(required(await s.live('402')).prices, ['8.00', '8.00']);

    // The answer of a finished publish got lost, a price was saved, and the browser asks again.
    await s.method(id, '8.50', '4');
    active(await s.publish('402', { key, draftVersion }));
    assert.deepEqual(required(await s.live('402')).prices, ['8.50', '8.50']);

    // Shopify is down: the save doesn't need it.
    s.provider.down = true;
    assert.deepEqual(liveOf(await s.method(id, '9.00', '5')), { changed: 2, own: 0 });
    s.provider.down = false;
    assert.deepEqual(required(await s.live('401')).prices, ['9.00', '9.00']);
  } finally {
    await s.core.close();
  }
});

for (const [what, breaks, error] of [
  ['one product that fails', "RAISE EXCEPTION 'synthetic failure'", /synthetic failure/],
  ['a statement that takes too long', 'PERFORM pg_sleep(60)', /statement timeout/],
  ['a database connection that breaks', 'PERFORM pg_terminate_backend(pg_backend_pid())', /terminat/],
] as const)
  test(`${what} half-way rolls the whole save back, and saving again works`, { skip: !database }, async () => {
    const s = await shop();
    // As the web's pool, only shorter.
    const pool = reportPoolClientErrors(new Pool({ connectionString: database, statement_timeout: 3000 }), () => {});
    const core = createDurableCore(pool);
    const methods = createMethodLibrary(core, { currency: async () => 'USD' });
    try {
      const id = randomUUID();
      await s.method(id, '5.00', null);
      for (const product of ['501', '502']) {
        await s.draft(product, setup(product, [id], '5.00', small));
        active(await s.publish(product));
      }
      const state = async () =>
        (
          await s.pool.query(
            `SELECT (SELECT jsonb_agg(to_jsonb(c) ORDER BY config_id) FROM product_configs c WHERE shop_id=$1) AS configs,
              (SELECT count(*) FROM config_revisions WHERE shop_id=$1) AS versions,
              (SELECT count(*) FROM publication_operations WHERE shop_id=$1) AS publications,
              (SELECT jsonb_agg(to_jsonb(m)) FROM method_catalog m WHERE shop_id=$1) AS methods`,
            [s.shopId],
          )
        ).rows[0];
      const before = await state();
      const catalog = required(
        (await s.methods.catalog?.(s.actor))?.methods.find((item) => item.configuration.id === id),
      );
      const key = randomUUID();
      const save = () =>
        required(methods.saveConfiguration)(s.actor, { ...catalog.configuration, amount: '6.00' }, '1', key);
      const suffix = s.shopId.replaceAll('-', '');
      const broken = (await s.config('502')).configId;
      // The drafts, the method and the first product's versions are written by then.
      await s.pool.query(`CREATE FUNCTION fail_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.config_id='${broken}' THEN ${breaks}; END IF; RETURN NEW; END $$;
        CREATE TRIGGER fail_${suffix} BEFORE INSERT ON publication_operations FOR EACH ROW EXECUTE FUNCTION fail_${suffix}()`);
      try {
        await assert.rejects(save(), error);
      } finally {
        await s.pool.query(`DROP TRIGGER fail_${suffix} ON publication_operations; DROP FUNCTION fail_${suffix}()`);
      }
      assert.deepEqual(await state(), before);
      // The page sends the same request again.
      assert.equal((await save()).kind, 'saved');
      for (const product of ['501', '502']) assert.deepEqual(required(await s.live(product)).prices, ['6.00', '6.00']);
    } finally {
      await core.close();
      await s.core.close();
    }
  });

test('a save whose answer was lost: the same request again changes nothing more, and the next save works', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('511', setup('511', [id], '5.00', small));
    active(await s.publish('511'));
    const { configuration } = required(
      (await s.methods.catalog?.(s.actor))?.methods.find((item) => item.configuration.id === id),
    );
    const key = randomUUID();
    const save = () => required(s.methods.saveConfiguration)(s.actor, { ...configuration, amount: '6.00' }, '1', key);
    const first = await save();
    assert.equal(first.kind, 'saved');
    const { effectiveRevisionId, draftVersion } = await s.config('511');
    assert.deepEqual(await save(), first);
    const after = await s.config('511');
    assert.deepEqual([after.effectiveRevisionId, after.draftVersion], [effectiveRevisionId, draftVersion]);
    await s.method(id, '7.00', '2');
    assert.deepEqual(required(await s.live('511')).prices, ['7.00', '7.00']);
  } finally {
    await s.core.close();
  }
});

test('#1332: a new price is no publish, so a plan of 3 keeps the products it chose by itself', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    const products = ['521', '522', '523', '524'];
    for (const product of products) {
      await s.draft(product, setup(product, [id], '5.00', small));
      active(await s.publish(product));
    }
    const scope = { shopId: s.shopId, installationGeneration: '1' };
    const included = async () => (await s.core.includedProducts.read(scope, 3)).productIds;
    assert.deepEqual(await included(), ['521', '522', '523']);
    // Now the fourth sells best.
    const client = await s.pool.connect();
    const purchase = randomUUID();
    await client.query('BEGIN; SET LOCAL session_replication_role=replica');
    await client.query(
      `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
       VALUES($1,$2,1,'gid://shopify/Order/1',clock_timestamp()-interval '1 day','USD',1,false)`,
      [purchase, s.shopId],
    );
    await client.query(`INSERT INTO purchase_lines VALUES($1,1,$2,$3,'gid://shopify/LineItem/1',0,'524','1',1,1)`, [
      s.shopId,
      purchase,
      randomUUID(),
    ]);
    await client.query('COMMIT');
    client.release();
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 4, own: 0 });
    assert.deepEqual(await included(), ['521', '522', '523']);
  } finally {
    await s.core.close();
  }
});

const waits = async (s: Awaited<ReturnType<typeof shop>>, productId: string) =>
  (
    await s.pool.query('SELECT waiting_prices AS w FROM product_configs WHERE config_id=$1', [
      (await s.config(productId)).configId,
    ])
  ).rows[0].w !== null;
/** A publish that stops after its product went off sale, before one of its fields is written. */
const stopOffSale = async (
  s: Awaited<ReturnType<typeof shop>>,
  productId: string,
  more: Parameters<typeof s.publish>[1] = {},
) => {
  s.provider.endOffSale = true;
  const outcome = await s.publish(productId, more);
  assert.equal(outcome.kind, 'resend', JSON.stringify(outcome));
  assert.equal(s.status(productId), 'DRAFT');
  s.provider.endOffSale = false;
  s.actor.expiresAtMs = Date.now() + 3_600_000;
};
/** What the worker does when nobody sends a stopped request again. */
const undo = async (s: Awaited<ReturnType<typeof shop>>) => {
  // Quiet for an hour. Only this shop's: other tests publish in the same database.
  const client = await s.pool.connect();
  await client.query('BEGIN; SET LOCAL session_replication_role=replica');
  for (const [table, column] of [
    ['publication_operations', 'requested_at'],
    ['m4_publication_progress', 'updated_at'],
    ['m5_activation_state', 'updated_at'],
  ])
    await client.query(`UPDATE ${table} SET ${column}=${column}-interval '1 hour' WHERE shop_id=$1`, [s.shopId]);
  await client.query('COMMIT');
  client.release();
  const pass = s.core.publicationAbandonment.create({
    appClientId: 'a'.repeat(32),
    mode: 'restore',
    abandonAfterMs: 600_000,
    releaseWaitFlagMs: 3_600_000,
    claimStaleMs: 600_000,
    acquireToken: async () => ({
      kind: 'usable',
      shopDomain: 'synthetic.myshopify.com',
      accessToken: 'synthetic-test-only',
      accessExpiresAt: new Date(Date.now() + 3_600_000),
    }),
    availability: () => s.availability,
    onRowError: (error) => {
      throw error;
    },
  });
  for (let turn = 0; turn < 3; turn++) await pass.runPass();
};

test('the worker puts a waiting price live when it undoes a stopped take-off', { skip: !database }, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('601', setup('601', [id], '5.00', small));
    active(await s.publish('601'));
    const key = `publish-${randomUUID()}`;
    const { draftVersion } = await s.config('601');
    // Off sale, and Shopify fails before the first field of the take-off is written.
    await stopOffSale(s, '601', { takeOff: true, key, draftVersion });
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 1, own: 0 });
    assert.ok(await waits(s, '601'));
    const before = (await s.config('601')).effectiveRevisionId;
    // Not while it is off sale.
    await s.core.livePrices.settleDue(100);
    assert.equal((await s.config('601')).effectiveRevisionId, before);
    await undo(s);
    assert.equal(s.status('601'), 'ACTIVE');
    assert.deepEqual(required(await s.live('601')).prices, ['5.00', '5.00']);
    // With no more rights than the worker's role has.
    const role = `price_worker_${s.shopId.replaceAll('-', '')}`;
    const grants = required(
      (await readFile(new URL('../../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8')).split(
        '-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.',
      )[1],
    )
      .replace(/\nCOMMIT;\s*$/, '')
      .replaceAll('insignia_queue_consume', role);
    await s.pool.query(`CREATE ROLE ${role} NOLOGIN`);
    await s.pool.query(grants);
    const worker = createDurableCore(new Pool({ connectionString: database, options: `-c role=${role}` }));
    try {
      await worker.livePrices.settleDue(100);
    } finally {
      await worker.close();
      await s.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
    assert.deepEqual(required(await s.live('601')).prices, ['6.00', '6.00']);
    assert.equal(await waits(s, '601'), false);
    // The stopped request arrives after all: it still answers that it was undone.
    const late = await s.publish('601', { takeOff: true, key, draftVersion });
    assert.equal(late.kind === 'accepted' && late.state, 'ABANDONED_RESTORED', JSON.stringify(late));
    assert.deepEqual(required(await s.live('601')).prices, ['6.00', '6.00']);
    active(await s.publish('601'));
  } finally {
    await s.core.close();
  }
});

test('a request that never started: the price waits until it lapses, and it never starts later', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('701', setup('701', [id], '5.00', small));
    active(await s.publish('701'));
    const key = `publish-${randomUUID()}`;
    const { draftVersion } = await s.config('701');
    s.provider.down = true;
    await assert.rejects(s.publish('701', { key }), /Synthetic outage/);
    s.provider.down = false;
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 1, own: 0 });
    // Meanwhile only the name changes: the price that waits stays the one that was saved.
    await s.method(id, '6.00', '2', { name: 'Printing' });
    await s.core.livePrices.settleDue(100);
    assert.deepEqual(required(await s.live('701')).prices, ['5.00', '5.00']);
    await s.pool.query(
      "UPDATE m5_current_publication_pointer SET updated_at=clock_timestamp()-interval '11 minutes' WHERE shop_id=$1",
      [s.shopId],
    );
    await s.core.livePrices.settleDue(100);
    assert.deepEqual(required(await s.live('701')).prices, ['6.00', '6.00']);
    const late = await s.publish('701', { key, draftVersion });
    assert.equal(late.kind === 'accepted' && late.state, 'ABANDONED_RESTORED', JSON.stringify(late));
    assert.deepEqual(required(await s.live('701')).prices, ['6.00', '6.00']);
    active(await s.publish('701'));
  } finally {
    await s.core.close();
  }
});

test('a price saved during the first publish, and one that no longer has a product to go to', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('801', setup('801', [id], '5.00', small));
    const key = `publish-${randomUUID()}`;
    const { draftVersion } = await s.config('801');
    await stopOffSale(s, '801', { key, draftVersion });
    assert.deepEqual(await s.core.livePrices.use(s.shopId, id, 'USD'), { changed: 1, own: 0 });
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 1, own: 0 });
    let again = await s.publish('801', { key, draftVersion });
    for (let turn = 0; turn < 3 && again.kind === 'accepted' && again.state !== 'ACTIVE'; turn++)
      again = await s.publish('801', { key, draftVersion });
    active(again);
    assert.deepEqual(required(await s.live('801')).prices, ['6.00', '6.00']);
    assert.equal(s.status('801'), 'ACTIVE');

    // A first publish that is undone: nothing is live, so the price only stays in the draft.
    await s.draft('802', setup('802', [id], '6.00', small));
    await stopOffSale(s, '802');
    assert.deepEqual(liveOf(await s.method(id, '7.00', '2')), { changed: 2, own: 0 });
    await undo(s);
    await s.core.livePrices.settleDue(100);
    assert.equal(await waits(s, '802'), false);
    assert.equal(await s.live('802'), null);
    active(await s.publish('802'));
    assert.deepEqual(required(await s.live('802')).prices, ['7.00', '7.00']);
  } finally {
    await s.core.close();
  }
});

test('while a price waits: a newer one replaces it, an own price stays, and a reinstall ends it', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    for (const product of ['811', '812', '813']) {
      await s.draft(product, setup(product, [id], '5.00', small));
      active(await s.publish(product));
    }
    /** A publish that was asked for but never started. */
    const wait = async (product: string) => {
      s.provider.down = true;
      await assert.rejects(s.publish(product), /Synthetic outage/);
      s.provider.down = false;
    };
    for (const product of ['811', '812', '813']) await wait(product);
    await s.method(id, '6.00', '1');
    await s.method(id, '7.00', '2');
    for (const product of ['811', '812', '813']) assert.ok(await waits(s, product));

    /** The publish that never started has lapsed. */
    const lapse = async (product: string) =>
      s.pool.query(
        `UPDATE m5_current_publication_pointer SET updated_at=clock_timestamp()-interval '11 minutes'
         WHERE shop_id=$1 AND config_id=$2`,
        [s.shopId, (await s.config(product)).configId],
      );

    // The newest price wins.
    await lapse('811');
    await s.core.livePrices.settle(s.shopId, (await s.config('811')).configId);
    assert.deepEqual(required(await s.live('811')).prices, ['7.00', '7.00']);

    // The merchant gives the product its own price and publishes that.
    await s.draft('812', setup('812', [id], '7.00', small, 'method'));
    await lapse('812');
    active(await s.publish('812'));
    assert.equal(await waits(s, '812'), false);
    assert.deepEqual(required(await s.live('812')).prices, ['9.00', '9.00']);

    // Uninstalled and installed again: nothing is live, and the price that waited doesn't arrive.
    const versions = async () =>
      (await s.pool.query('SELECT count(*) FROM config_revisions WHERE shop_id=$1', [s.shopId])).rows[0].count;
    const before = await versions();
    await s.core.transactions.run((tx) => s.core.tenants.startInstallation(tx, s.shopId));
    await s.core.livePrices.settle(s.shopId, (await s.config('813')).configId);
    assert.equal(await waits(s, '813'), false);
    assert.equal(await s.live('813'), null);
    assert.equal((await s.config('813')).effectiveRevisionId, null);
    assert.equal(await versions(), before);
  } finally {
    await s.core.close();
  }
});

type Product = SelectedProductSetup['product'];
type CopyClient = {
  load(signal: AbortSignal): Promise<void>;
  hydrate(ids: string[], signal: AbortSignal): Promise<{ product: Product | null }[]>;
  inspect(product: Product): { product: Product; readiness: string; links?: MethodLinks };
  save(product: Product, intent: object, links: MethodLinks): Promise<void>;
};
type CreateCopyClient = (input: {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  request(path: string, init?: RequestInit): Promise<unknown>;
}) => CopyClient;
// Loaded at run time: its types lead to the window's .tsx, which this project has no JSX for.
const copyClient = new URL('../../../../frontend/admin/src/islands/selected-product-copy.ts', import.meta.url).href;

/** Copies a saved setup as the copy window does: the real client, against the real services. */
async function copySetup(
  s: Awaited<ReturnType<typeof shop>>,
  sourceId: string,
  targetIds: string[],
  options: { includePrices?: boolean; before1399?: boolean } = {},
) {
  const scope = required(
    await s.core.tenants.getActiveAuthorizationScope({ shopId: s.shopId, installationGeneration: '1' }),
  );
  const memory = new Map<string, string>();
  const { createSelectedProductCopyPorts }: { createSelectedProductCopyPorts: CreateCopyClient } = await import(
    copyClient
  );
  const ports = createSelectedProductCopyPorts({
    storage: {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => void memory.set(key, value),
      removeItem: (key) => void memory.delete(key),
    },
    async request(path, init) {
      if (path === '/api/admin/preferences')
        return {
          version: 'merchant-preferences-v1',
          authority: sha256CanonicalJson(scope),
          canEdit: true,
          shop: s.actor.shop,
          guidanceVersion: '0',
          wordingVersion: '0',
          notificationsVersion: '0',
          notifications: { customerArtworkEmail: true },
          guidance: { dismissed: false, completedSteps: [] },
          overlays: { en: { locale: 'en', messages: {} } },
        };
      if (path === '/api/admin/methods?view=catalog') return required(s.methods.catalog)(s.actor);
      const productId = `gid://shopify/Product/${path.split('/').at(-2)}`;
      if (!init?.method) return JSON.parse(JSON.stringify(await s.configs.read(s.actor, productId)));
      const headers = new Headers(init.headers);
      const key = required(headers.get('Idempotency-Key'));
      const permit = required(headers.get('X-Insignia-Setup-Authority'));
      if (init.method === 'POST') return s.configs.create(s.actor, productId, key, permit);
      const { action: _, ...body } = JSON.parse(String(init.body));
      const saved = await s.configs.save(s.actor, productId, { ...body, idempotencyKey: key, authority: permit });
      assert.equal(saved.kind, 'saved', JSON.stringify(saved));
      return saved;
    },
  });
  const { signal } = new AbortController();
  const gid = (id: string) => `gid://shopify/Product/${id}`;
  await ports.load(signal);
  const read = async (id: string) =>
    ports.inspect(required(required((await ports.hydrate([gid(id)], signal))[0]).product));
  const source = await read(sourceId);
  for (const id of targetIds) {
    const target = await read(id);
    assert.equal(target.readiness, 'ready');
    const chosen = {
      selectedViewIds: source.product.views.map((view) => view.id),
      includePrices: options.includePrices ?? true,
    };
    const copied = copyPlacementSetup(source.product, target.product, {
      ...chosen,
      defaultSizeName: 'Standard',
      sourceLinks: required(source.links),
      targetLinks: required(target.links),
    });
    assert.ok(copied.kind === 'copied');
    await ports.save(
      copied.product,
      { ...chosen, includeMethods: true, sourceSignature: 'a'.repeat(64) },
      options.before1399 ? {} : copied.links,
    );
  }
}
const savedSetup = async (s: Awaited<ReturnType<typeof shop>>, productId: string) =>
  required(MerchantDraftSchema.parse((await s.config(productId)).draftValue).selectedSetup);
/** What is left to do for a copy: a photo, a look at the placement, and publishing. */
async function finishCopy(s: Awaited<ReturnType<typeof shop>>, productId: string) {
  const value = await savedSetup(s, productId);
  const [image] = setup(productId, [randomUUID()], '1.00', small).product.images;
  value.product.images = [required(image)];
  for (const view of value.product.views)
    Object.assign(view, { imageUrl: image?.url, imageWidth: 1000, imageHeight: 1200, needsAlignmentReview: false });
  await s.draft(productId, value);
  active(await s.publish(productId));
}
/** A setup made in the editor, where a method keeps its library id. */
const editorSetup = (productId: string, id: string, own?: 'method' | 'one-size') =>
  SelectedProductSetupSchema.parse(
    JSON.parse(JSON.stringify(setup(productId, [id], '5.00', small, own)).replaceAll('"print"', JSON.stringify(id))),
  );

test('#1399: in a copy a followed size gets the new method price, and an own size price stays', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    await s.draft('901', editorSetup('901', id, 'one-size'));
    await copySetup(s, '901', ['902']);
    await copySetup(s, '901', ['903'], { includePrices: false });
    await finishCopy(s, '902');
    await finishCopy(s, '903');
    const live = async (productId: string) => required(await s.live(productId)).prices.sort();
    assert.deepEqual(await live('902'), ['5.00', '9.00']);
    // The own price was not copied, so that size isn't offered; the other has the method's price.
    assert.deepEqual(await live('903'), ['5.00']);

    assert.deepEqual(liveOf(await s.method(id, '6.00', '1')), { changed: 2, own: 0 });
    assert.deepEqual(await live('902'), ['6.00', '9.00']);
    assert.deepEqual(await live('903'), ['6.00']);
    const sizes = (await savedSetup(s, '903')).product.views[0]?.placements[0]?.sizes;
    assert.deepEqual(
      sizes?.map((size) => size.prices[id]),
      ['', '6.00'],
    );
    // A copy made now, of a setup that has seen neither price since, starts with the current one.
    await copySetup(s, '901', ['904']);
    await finishCopy(s, '904');
    assert.deepEqual(await live('904'), ['6.00', '9.00']);
  } finally {
    await s.core.close();
  }
});

test('#1399: one save reaches 40 copies; own prices, own names and copies from before stay, and all are counted', {
  skip: !database,
}, async () => {
  const s = await shop();
  try {
    const id = randomUUID();
    await s.method(id, '5.00', null);
    const named = editorSetup('950', id);
    required(named.methodBindings[id]).name = field('Our print', 'product');
    await s.draft('949', editorSetup('949', id));
    await s.draft('950', named);
    await s.draft('951', editorSetup('951', id, 'method'));
    const copies = Array.from({ length: 40 }, (_, index) => String(1001 + index));
    const old = ['1101', '1102'];
    await copySetup(s, '949', copies.slice(1));
    await copySetup(s, '950', copies.slice(0, 1));
    await copySetup(s, '951', ['1201']);
    await copySetup(s, '949', old, { before1399: true });
    for (const productId of [...copies, '1201', ...old]) await finishCopy(s, productId);

    const expected = { changed: 40, own: 3 };
    assert.deepEqual(await s.methods.livePrices?.(s.actor, id), expected);
    assert.deepEqual(liveOf(await s.method(id, '6.00', '1', { name: 'Printing on fabric' })), expected);
    for (const productId of copies)
      assert.deepEqual(required(await s.live(productId)).prices, ['6.00', '6.00'], productId);
    assert.deepEqual(required(await s.live('1201')).prices, ['9.00', '9.00']);
    for (const productId of old) assert.deepEqual(required(await s.live(productId)).prices, ['5.00', '5.00']);
    const nameOf = async (productId: string) => (await savedSetup(s, productId)).product.methods[0]?.name;
    assert.equal(await nameOf('1001'), 'Our print');
    for (const productId of copies.slice(1)) assert.equal(await nameOf(productId), 'Printing on fabric');
    assert.equal(await nameOf('1101'), 'Print');
    // The name still goes live by publishing.
    assert.equal((await s.view('1002')).publishedSetup?.product.methods[0]?.name, 'Print');
  } finally {
    await s.core.close();
  }
});

/** LIVE_PRICE_STRESS=1,40,500 [LIVE_PRICE_SHAPE=large]: how long a save takes and holds the shop's lock. */
test('measure many live products in one save', { skip: !database || !STRESS.length }, async () => {
  const s = await shop();
  try {
    const shape = process.env.LIVE_PRICE_SHAPE === 'large' ? large : small;
    const ids = Array.from({ length: shape.methods }, () => randomUUID());
    const id = required(ids[0]);
    for (const each of ids) await s.method(each, '5.00', null);
    const versions = new Map<string, number>([[id, 1]]);
    let made = 0;
    const save = async (amount: string, more: object = {}) => {
      const version = required(versions.get(id));
      versions.set(id, version + 1);
      return s.method(id, amount, String(version), more);
    };
    const product = (index: number) => String(700_000 + index);
    const size = async () =>
      Number((await s.pool.query('SELECT pg_database_size(current_database())::text AS n')).rows[0]?.n);
    /** What an accept does first, over and over, and what every quote reads, while `run` runs. */
    const watched = async <T,>(run: () => Promise<T>) => {
      const probe = new Pool({ connectionString: database, max: 2 });
      let on = true;
      const lock = { longest: 0, refused: 0, tries: 0 };
      const read = { longest: 0 };
      const accepts = (async () => {
        const client = await probe.connect();
        while (on) {
          const from = performance.now();
          await client.query("BEGIN; SET LOCAL lock_timeout='2s'");
          await client
            .query(
              `SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id
               AND i.generation=s.current_generation WHERE s.shop_id=$1 FOR UPDATE OF s, i`,
              [s.shopId],
            )
            .catch(() => lock.refused++);
          await client.query('ROLLBACK');
          lock.tries++;
          lock.longest = Math.max(lock.longest, performance.now() - from);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        client.release();
      })();
      const reads = (async () => {
        while (on) {
          const from = performance.now();
          await s.live(product(0));
          read.longest = Math.max(read.longest, performance.now() - from);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })();
      const from = performance.now();
      const cpu = process.cpuUsage();
      const result = await run();
      const took = performance.now() - from;
      const { user, system } = process.cpuUsage(cpu);
      on = false;
      await Promise.all([accepts, reads]);
      await probe.end();
      return {
        result,
        took: Math.round(took),
        cpu: Math.round((user + system) / 1000),
        lock: { ...lock, longest: Math.round(lock.longest) },
        read: Math.round(read.longest),
      };
    };
    for (const count of STRESS) {
      const seeding = performance.now();
      if (!made) {
        await s.draft(product(0), setup(product(0), ids, '5.00', shape));
        active(await s.publish(product(0)));
        made = 1;
      }
      // The others are copies of the first, which was really published, as it is now.
      const client = await s.pool.connect();
      const own = await s.config(product(0));
      const effective = required(own.effectiveRevisionId);
      for (; made < count; made++) {
        const replace: [string, string][] = [
          [product(0), product(made)],
          [own.configId, randomUUID()],
          [effective, randomUUID()],
        ];
        const assets = await client.query('SELECT asset_id FROM config_revision_preview_assets WHERE revision_id=$1', [
          effective,
        ]);
        for (const row of assets.rows) replace.push([row.asset_id, randomUUID()]);
        await client.query('BEGIN; SET LOCAL session_replication_role=replica');
        for (const [table, where] of [
          ['product_configs', 'config_id=$1'],
          ['config_revisions', 'revision_id=$2'],
          ['config_revision_geometry', 'revision_id=$2'],
          ['config_revision_presentation', 'revision_id=$2'],
          [
            'merchant_preview_assets',
            'asset_id IN (SELECT asset_id FROM config_revision_preview_assets WHERE revision_id=$2)',
          ],
          ['config_revision_preview_assets', 'revision_id=$2'],
          ['publication_operations', 'operation_id=$2'],
          ['m4_publication_progress', 'operation_id=$2'],
          ['m5_current_publication_pointer', 'config_id=$1'],
        ]) {
          const found = await client.query(
            `SELECT to_jsonb(t) AS row FROM ${table} t WHERE $1::text IS NOT NULL AND $2::text IS NOT NULL AND ${where}`,
            [own.configId, effective],
          );
          for (const { row } of found.rows) {
            const copy = JSON.parse(
              replace.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(row)),
            );
            if (table === 'config_revisions') {
              copy.content_hash = revisionContentHash(copy.published_value);
              copy.published_value.revisionContentHash = copy.content_hash;
            }
            await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [
              JSON.stringify(copy),
            ]);
          }
        }
        await client.query('COMMIT');
      }
      client.release();
      await s.pool.query('ANALYZE');
      assert.ok(await s.live(product(count - 1)));
      console.log(`${count} ready in ${Math.round((performance.now() - seeding) / 1000)} s`);
      const today = await watched(() => save(count === STRESS[0] ? '5.00' : '6.00', { name: `Print ${count}` }));
      for (const round of ['1', '2', '3', '4', '5']) {
        const before = await size();
        for (const step of Object.keys(s.timed)) delete s.timed[step];
        const now = await watched(() => save(`6.${count % 10}${round}`, { name: `Print ${count}` }));
        assert.equal((liveOf(now.result) as { changed: number }).changed, count);
        console.log(
          JSON.stringify({
            count,
            round,
            today: { ...today, result: undefined },
            now: { ...now, result: undefined },
            steps: { ...s.timed },
            bytes: (await size()) - before,
          }),
        );
      }
    }
  } finally {
    await s.core.close();
  }
});
