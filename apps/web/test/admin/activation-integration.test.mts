import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';

type Remote = Parameters<DurableCore['productionPublications']['create']>[0]['remote'];

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import type { ExpectedFunctionBuild, FunctionArtifactIdentity } from '@insignia/application';
import { newOutboxEvent, SigningKeyLifecycle } from '@insignia/application';
import { createDurableCore, sha256CanonicalJson } from '@insignia/database';
import { createShopifyAvailabilityHoldV3Port } from '@insignia/shopify';
import { Pool } from 'pg';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { createServerActivationReadiness } from '../../src/server/admin/release-evidence.ts';
import { adminServices, createProductionConfigService, required } from './support/fixtures.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';

const database = process.env.DATABASE_URL;
for (const ending of [
  'release-blocked',
  'active-drift',
  'active-key-drift',
  'active-epoch-drift',
  'active-destroyed-key',
  'restoration-pending',
  'continued-in-two-tabs',
  'taken-off',
])
  test(`real admin HTTP publish commits PG v3 activation and immutable evidence: ${ending}`, {
    skip: !database,
  }, async () => {
    const pool = new Pool({ connectionString: database });
    const core = createDurableCore(pool);
    try {
      let shopId = randomUUID(),
        configId = randomUUID(),
        revisionId = null,
        operationId = null;
      const clientId = 'a'.repeat(32),
        appId = '99999001',
        productId = '42';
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
            methods: [{ id: 'print' }],
            placements: [
              { id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: false },
            ],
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
              // Explicit synthetic production dimensions, independent of preview pixel geometry.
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
      await lifecycle.createPending({
        scope,
        keyId: 7,
        firstDay: 20000,
        lastDay: ending === 'active-destroyed-key' ? 20730 : 30000,
        seed: Buffer.alloc(32, 2),
      });
      await lifecycle.activate(scope, 7);
      const cells = new Map();
      const keys = {
        public_config: 'insignia_public_config_v2',
        registration: 'insignia_registration_v2',
        policy: 'insignia_policy_v2',
      };
      let remoteDown = false;
      const remote: Remote = {
        read: async (target) => {
          if (remoteDown) throw new Error('Synthetic outage');
          return cells.get(target.field) ?? null;
        },
        set: async (target) => {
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
          return { observed };
        },
      };
      let status = 'ACTIVE',
        version = 0,
        mutationCount = 0;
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
              ? [
                  {
                    publication: { id: 'gid://shopify/Publication/303' },
                    isPublished: true,
                    publishDate: '2026-10-01T11:00:00Z',
                  },
                ]
              : [],
          pageInfo: { hasNextPage: false, hasPreviousPage: false },
        },
      });
      const availability = createShopifyAvailabilityHoldV3Port({
        now,
        isCurrent: async (supplied) => {
          const active = await core.tenants.getActiveAuthorizationScope({
            shopId: supplied.shopId,
            installationGeneration: supplied.installationGeneration,
          });
          return (
            active?.shopifyShopId === providerShop &&
            supplied.shopifyShopId === `gid://shopify/Shop/${providerShop}` &&
            supplied.appClientId === clientId
          );
        },
        credentials: {
          acquire: async () => ({
            kind: 'usable',
            shopDomain: 'synthetic.myshopify.com',
            accessToken: 'synthetic-test-only',
            accessExpiresAt: new Date('2026-10-02T00:00:00Z'),
          }),
        },
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          if (body.query.startsWith('mutation')) {
            assert.deepEqual(Object.keys(body.variables.product).sort(), ['id', 'status']);
            assert.equal(body.variables.product.id, `gid://shopify/Product/${productId}`);
            status = body.variables.product.status;
            version++;
            mutationCount++;
            if (ending === 'restoration-pending' && status === 'ACTIVE')
              throw new Error('Synthetic lost restore response');
            return Response.json({ data: { productUpdate: { product: product(), userErrors: [] } } });
          }
          return Response.json({
            data: {
              shop: { id: `gid://shopify/Shop/${providerShop}` },
              currentAppInstallation: {
                app: { apiKey: clientId },
                accessScopes: [
                  { handle: 'read_products' },
                  { handle: 'write_products' },
                  { handle: 'read_publications' },
                ],
              },
              node: product(),
              // #656 O2: the product and its direct anchor reads (aliases a0, a1, ...) in one document.
              ...Object.fromEntries(
                Object.entries(body.variables)
                  .filter(([key]) => /^a[0-9]+$/.test(key))
                  .map(([key, id]) => [
                    key,
                    {
                      __typename: 'Publication',
                      id,
                      autoPublish: true,
                      supportsFuturePublishing: true,
                      includedProducts: {
                        nodes: [{ id: `gid://shopify/Product/${productId}` }],
                        pageInfo: { hasNextPage: false, hasPreviousPage: false },
                      },
                    },
                  ]),
              ),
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
      const strip = ({ wasmSha256, ...rest }: FunctionArtifactIdentity) => rest;
      const observation = {
        ...artifactScope,
        observedAt: now().toISOString(),
        transform: strip(build.transform),
        validation: strip(build.validation),
      };
      let releaseReady = ending !== 'continued-in-two-tabs';
      let eligible = true;
      let shopCurrency = 'USD';
      let isGiftCard: true | undefined;
      const readiness = createServerActivationReadiness(
        {
          expectedBuild: { read: async () => build },
          observeFunctions: async () => ({ transform: 'present', validation: 'present', observation }),
          currentDay: () => 20727,
        },
        {
          read: async () =>
            releaseReady
              ? {
                  version: 'm5-trusted-release-v1',
                  recordId: 'synthetic-release-1',
                  activeAppVersionRef: 'synthetic-release',
                  attestation: {
                    ...build,
                    evidenceKind: 'RELEASE_BOUND',
                    observedAt: now().toISOString(),
                    expiresAt: '2026-10-02T00:00:00Z',
                  },
                }
              : null,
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
      });
      const actor = {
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
      const catalog = {
        get: async (_actor: import('../../src/server/admin/contracts.js').AdminActor, gid: string) =>
          gid === `gid://shopify/Product/${productId}`
            ? { id: gid, title: 'Synthetic admin shirt', status, imageUrl: null, variants: [], isGiftCard }
            : null,
        shopCurrency: async () => shopCurrency,
      };
      const configs = createProductionConfigService({
        core,
        catalog,
        eligibility: async () => ({ allowed: eligible, reason: eligible ? null : 'Synthetic feature revoked' }),
        publication: () => activation.publications,
        activation: () => activation,
        capturePublicationPreviews: (actor, input) => captureSyntheticPublicationPreviews(core, actor, input),
      });
      const services = adminServices({
        appOrigin: 'https://synthetic.example',
        authenticate: async () => actor,
        catalog,
        configs,
      });
      let draftVersion = '1';
      const publish = async (key: string, action: 'publish' | 'take-off' = 'publish') =>
        handleAdminRequest(
          new Request(`https://synthetic.example/api/admin/products/${productId}/config`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer synthetic-identity',
              Origin: 'https://synthetic.example',
              'Content-Type': 'application/json',
              'Idempotency-Key': key,
            },
            body: JSON.stringify({ action, configId, draftVersion }),
          }),
          services,
          { kind: 'config', productId: `gid://shopify/Product/${productId}` },
        );
      const response = await publish('m5-018-first-publication');
      if (ending === 'continued-in-two-tabs') {
        // #1161: the publish stopped, and its tab is gone. Every other tab reads the same request from the server.
        const view = async () => required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config);
        assert.equal((await response.json()).state, 'ACTIVATION_WAITING_RELEASE');
        releaseReady = true;
        const { draft, publication: stopped } = await view();
        const requestKey = required(stopped.requestKey);
        assert.equal(requestKey, 'm5-018-first-publication');
        assert.equal(stopped.sourceDraftVersion, '1');
        // It counts as stopped only a minute after its last record, whichever of the three was last.
        const records = ['m5_current_publication_pointer', 'm4_publication_progress', 'm5_activation_state'];
        for (const aged of [0, 1, 2, 3]) {
          assert.equal((await view()).publication.quiet, aged === records.length, `${aged} records are a minute old`);
          if (records[aged])
            await pool.query(`BEGIN; SET LOCAL session_replication_role='replica';
              UPDATE ${records[aged]} SET updated_at=updated_at-interval '1 minute' WHERE shop_id='${shopId}'; COMMIT`);
        }
        // Someone saves a newer draft before the publish is continued.
        const newer = await core.transactions.run((tx) =>
          core.configs.updateDraft(tx, {
            shopId,
            configId,
            expectedVersion: '1',
            schemaVersion: 'm3-config-draft-v1',
            draftValue: { ...MerchantDraftSchema.parse(draft), labels: { placements: { front: 'Newer name' } } },
          }),
        );
        assert.equal(newer.kind, 'updated');
        // Read-only staff cannot continue it, and the key belongs to the draft it was sent with.
        actor.canEdit = false;
        assert.equal((await publish(requestKey)).status, 403);
        actor.canEdit = true;
        draftVersion = '2';
        assert.equal((await publish(requestKey)).status, 409);
        draftVersion = required(stopped.sourceDraftVersion);
        assert.equal(mutationCount, 0);
        const answers = await Promise.all([publish(requestKey), publish(requestKey)]);
        for (const answer of answers) {
          assert.equal(answer.status, 202);
          assert.equal((await answer.json()).revisionId, stopped.revisionId);
        }
        const after = await view();
        assert.equal(after.publication.state, 'ACTIVE');
        assert.equal(after.publication.activeRevisionId, stopped.revisionId);
        assert.equal(after.publication.sourceDraftVersion, '1', 'The newer draft is not published');
        assert.equal(after.draftVersion, '2');
        assert.equal(status, 'ACTIVE');
        assert.equal(mutationCount, 2, 'One hold and one restore, whoever sent them');
        return;
      }
      if (ending === 'restoration-pending') {
        assert.equal(response.status, 503, 'A lost restore response remains unavailable');
        const oldPointer = await core.configs.getCurrentPublication(shopId, configId);
        assert.equal(
          required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config).publication.state,
          'ACTIVATED_RESTORATION_PENDING',
        );
        assert.equal((await publish('m5-018-new-during-restoration')).status, 409);
        assert.equal(
          required(await core.configs.getCurrentPublication(shopId, configId)).operationId,
          required(oldPointer).operationId,
        );
        assert.equal((await publish('m5-018-first-publication')).status, 503);
        assert.equal(
          required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config).publication.state,
          'ACTIVATED_RESTORATION_PENDING',
        );
        const events = await core.outbox.claim(
          shopId,
          new Date(),
          'm5-018-restoration-proof',
          new Date(Date.now() + 30000),
          100,
        );
        const intents = events.filter((event) => event.eventType === 'm5.publication.intent');
        assert.equal(intents.length, 1, 'Rejected admission creates no second revision intent/outbox');
        assert.equal(required(intents[0]).businessKey, required(oldPointer).operationId);
        assert.equal(
          required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId,
          required(oldPointer).operationId,
        );
        assert.equal(mutationCount, 2, 'Unsettled restore is never replayed');
        return;
      }
      assert.equal(response.status, 202);
      const result = await response.json();
      assert.equal(result.state, 'ACTIVE');
      operationId = revisionId = result.revisionId;
      const identity = { shopId, configId, operationId };
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, revisionId);
      const evidence = required(required(await activation.read(identity)).evidence);
      assert.ok(
        evidence.version === 'm5-activation-evidence-v3' && evidence.hold?.version === 'm5-availability-hold-v3',
      );
      assert.equal(required(evidence).admissionClass, 'FIRST_PUBLICATION');
      assert.equal(required(evidence).version, 'm5-activation-evidence-v3');
      assert.equal(required(evidence).decisionVersion, 3);
      assert.equal(required(evidence.hold).version, 'm5-availability-hold-v3');
      assert.deepEqual(required(evidence.hold).before.effectiveVisibility.publishedPublicationIds, [
        'gid://shopify/Publication/303',
      ]);
      assert.equal(required(required(evidence.hold).before.effectiveAnchors[0]).supportsFuturePublishing, true);
      assert.deepEqual(required(evidence.hold.held).effectiveVisibility.publishedPublicationIds, []);
      assert.equal(
        required(required(evidence.hold).acquisitionAcknowledgement).version,
        'm5-availability-mutation-ack-v3',
      );
      assert.equal(status, 'ACTIVE');
      assert.equal(required(await core.configs.getCurrentPublication(shopId, configId)).activationKind, 'RESTORED');
      assert.equal(await core.configs.getAvailabilityRecovery(shopId, configId), null);
      assert.equal(mutationCount, 2);
      assert.deepEqual(required(await activation.read(identity)).evidence, evidence);
      if (process.env.M5_ACTIVATION_EXAMPLE_PATH)
        await writeFile(process.env.M5_ACTIVATION_EXAMPLE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
      assert.equal((await (await publish('m5-018-first-publication')).json()).revisionId, revisionId);
      assert.equal(mutationCount, 2);
      assert.equal(
        required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config).publication.state,
        'ACTIVE',
      );
      const original = await core.configs.getValidatedPublishedRevision(shopId, revisionId);
      if (ending === 'taken-off') {
        const view = async () => required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config);
        const effective = () => core.acceptedQuotes.getEffective(shopId, productId);
        const policy = () => String(cells.get('policy').value).split(':')[2];
        const scope = { shopId, installationGeneration: '1' };
        const included = async () => (await core.includedProducts.read(scope, 1)).productIds;
        await core.transactions.run((tx) => core.includedProducts.choose(tx, scope, 1, [productId]));
        assert.equal(policy(), 'required');
        assert.ok(await effective());
        // A newer draft is saved, the plan ended and the shop's currency changed: none of them holds a take-off back.
        const { draft } = await view();
        const newer = await core.transactions.run((tx) =>
          core.configs.updateDraft(tx, {
            shopId,
            configId,
            expectedVersion: '1',
            schemaVersion: 'm3-config-draft-v1',
            draftValue: {
              ...MerchantDraftSchema.parse(draft),
              labels: { placements: { front: 'Newer name' } },
            },
          }),
        );
        assert.equal(newer.kind, 'updated');
        draftVersion = '2';
        eligible = false;
        shopCurrency = 'EUR';
        actor.canEdit = false;
        assert.equal((await publish('take-off-1', 'take-off')).status, 403);
        actor.canEdit = true;

        // While the worker may still be removing this product's old fields, nothing is recorded or written.
        await pool.query(
          `INSERT INTO leftover_product_fields(shop_id,installation_generation,fenced_products,fenced_until)
           VALUES($1,2,$2,clock_timestamp()+interval '1 minute')`,
          [shopId, [productId]],
        );
        const fenced = await publish('take-off-1', 'take-off');
        assert.equal(fenced.status, 422);
        const waiting = await fenced.json();
        assert.equal(waiting.code, 'STORE_PREPARING');
        assert.equal(waiting.noEffect, true);
        assert.ok(Date.parse(waiting.readyAt) > Date.now());
        assert.equal(required(await core.configs.getCurrentPublication(shopId, configId)).operationId, revisionId);
        assert.equal((await view()).publication.state, 'ACTIVE');
        await pool.query('DELETE FROM leftover_product_fields WHERE shop_id=$1', [shopId]);

        // One that never got to its first step is undone. The editor says that shoppers can customize again only while
        // nothing else stops them.
        remoteDown = true;
        await publish('take-off-0', 'take-off');
        remoteDown = false;
        await pool.query(
          `UPDATE m5_current_publication_pointer SET updated_at=now()-interval '11 minutes' WHERE shop_id=$1`,
          [shopId],
        );
        const undone = async () => {
          const { state, takingOff, stillCustomizable } = (await view()).publication;
          assert.deepEqual([state, takingOff], ['ABANDONED_RESTORED', true]);
          return stillCustomizable;
        };
        assert.equal(await undone(), undefined, 'The plan ended');
        eligible = true;
        assert.equal(await undone(), undefined, 'The shop currency changed');
        shopCurrency = 'USD';
        assert.equal(await undone(), true);
        const notLive = mock.method(core.acceptedQuotes, 'getEffective', async () => null);
        assert.equal(await undone(), undefined, 'The previous version is not live');
        notLive.mock.restore();
        eligible = false;
        shopCurrency = 'EUR';

        // A gift card published before this was refused can still be taken off, but not published.
        isGiftCard = true;
        const giftCard = await publish('publish-gift-card');
        assert.equal(giftCard.status, 422);
        assert.equal((await giftCard.json()).code, 'GIFT_CARD_UNSUPPORTED');

        // It stops halfway: the product stays offline or required, never sold plain.
        releaseReady = false;
        const stopped = await (await publish('take-off-1', 'take-off')).json();
        isGiftCard = undefined;
        assert.equal(stopped.state, 'ACTIVATION_WAITING_RELEASE');
        assert.ok(String(status) === 'DRAFT' || policy() === 'required');
        const during = (await view()).publication;
        assert.equal(during.takingOff, true);
        assert.equal(during.activeRevisionId, revisionId);
        assert.equal(during.requestKey, 'take-off-1');
        assert.equal((await publish('take-off-2', 'take-off')).status, 409);
        assert.equal((await publish('publish-meanwhile')).status, 409);

        // Any tab continues it as it continues a publish: with the same key.
        releaseReady = true;
        const finished = await publish('take-off-1');
        assert.equal(finished.status, 202);
        const done = await finished.json();
        assert.equal(done.state, 'ACTIVE');
        assert.equal(done.revisionId, stopped.revisionId);
        assert.equal(status, 'ACTIVE');
        assert.equal(policy(), 'optional');
        assert.equal(mutationCount, 4, 'One hold and one restore');
        const off = await view();
        assert.equal(off.publication.state, 'DRAFT');
        assert.equal(off.publication.activeRevisionId, null);
        assert.equal(off.publication.takingOff, undefined);
        assert.equal(off.draftVersion, '2');
        assert.equal(required(MerchantDraftSchema.parse(off.draft).labels?.placements).front, 'Newer name');
        assert.deepEqual(await included(), [productId], 'Only the store owner chooses another free product');
        assert.equal(await effective(), null);
        assert.equal(await core.configs.hasPublished(shopId), false);
        assert.deepEqual(await core.configs.getValidatedPublishedRevision(shopId, revisionId), original);

        // A repeated answer changes nothing; there is nothing left to take off.
        assert.equal((await (await publish('take-off-1')).json()).revisionId, done.revisionId);
        assert.equal((await publish('take-off-3', 'take-off')).status, 409);
        assert.equal(mutationCount, 4);

        // The kept setup is published again.
        eligible = true;
        shopCurrency = 'USD';
        const again = await (await publish('publish-again')).json();
        assert.equal(again.state, 'ACTIVE');
        assert.equal(policy(), 'required');
        assert.equal(status, 'ACTIVE');
        assert.equal(required(await effective()).config.revisionId, again.revisionId);
        assert.equal((await view()).publication.state, 'ACTIVE');
        return;
      }
      const save = async (mode: 'required' | 'optional') => {
        const draft = MerchantDraftSchema.parse(
          structuredClone(required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config).draft),
        );
        draft.mode = mode;
        const response = await handleAdminRequest(
          new Request('https://synthetic.example/api/admin/config', {
            method: 'PUT',
            headers: {
              Authorization: 'Bearer synthetic-identity',
              Origin: 'https://synthetic.example',
              'Content-Type': 'application/json',
              'Idempotency-Key': `m5-018-save-${draftVersion}`,
            },
            body: JSON.stringify({ action: 'save', configId, draftVersion, draft }),
          }),
          services,
          { kind: 'config', productId: `gid://shopify/Product/${productId}` },
        );
        if (mode === 'optional') {
          assert.equal(response.status, 422, 'New optional authoring remains forbidden');
          const rejected = await response.json();
          assert.equal(rejected.kind, 'invalid');
          assert.equal(rejected.noEffect, true);
          const unchanged = required(await core.configs.getConfig(shopId, configId));
          assert.equal(unchanged.draftVersion, draftVersion);
          assert.equal(MerchantDraftSchema.parse(unchanged.draftValue).mode, 'required');
        } else {
          assert.equal(response.status, 200);
          draftVersion = (await response.json()).draftVersion;
        }
        return draft;
      };
      async function historicalOptionalIntent(draft: MerchantDraft, key: string) {
        // Arrange a legitimate immutable optional intent admitted by the older
        // authoring policy. Current HTTP authoring above must still reject it.
        await core.transactions.run(async (tx) => {
          await core.tenants.lockActiveAuthorizationScope(tx, { shopId, installationGeneration: '1' });
          const updated = await core.configs.updateDraft(tx, {
            shopId,
            configId,
            expectedVersion: draftVersion,
            schemaVersion: 'm3-config-draft-v1',
            draftValue: draft,
          });
          assert.equal(updated.kind, 'updated');
          if (updated.kind !== 'updated') throw new Error('Historical draft arrangement conflicted');
          draftVersion = updated.config.draftVersion;
          const historicalRevisionId = randomUUID();
          const identity = {
            shopId,
            namespace: 'm5-publish-config',
            key,
            requestDigest: sha256CanonicalJson({
              productId: `gid://shopify/Product/${productId}`,
              configId,
              draftVersion,
            }),
          };
          assert.equal((await core.commands.reserve(tx, identity)).kind, 'reserved');
          await core.configs.createValidatedRevision(tx, {
            shopId,
            configId,
            revisionId: historicalRevisionId,
            publishedValue: {
              version: 'm2-published-config-v1',
              shopId,
              productId,
              revisionId: historicalRevisionId,
              shopCurrency: draft.shopCurrency,
              methods: draft.methods,
              placements: draft.placements,
              productionOptions: draft.productionOptions,
              pricingRules: draft.pricingRules,
            },
            geometry: { version: 'm5-geometry-v1', value: draft.geometry },
            presentation: { version: 'm5-presentation-v1', labels: draft.labels ?? {} },
            sourceDraftVersion: draftVersion,
            sourceInstallationGeneration: '1',
            mode: 'optional',
            createdByRef: actor.staffId,
          });
          await core.configs.setCurrentPublicationPointer(tx, {
            shopId,
            configId,
            revisionId: historicalRevisionId,
            installationGeneration: '1',
            sourceDraftVersion: draftVersion,
            idempotencyKey: key,
          });
          const occurredAt = new Date();
          await core.outbox.add(
            tx,
            newOutboxEvent({
              shopId,
              installationGeneration: '1',
              eventType: 'm5.publication.intent',
              schemaVersion: 1,
              aggregateRef: configId,
              businessKey: historicalRevisionId,
              payload: {
                configId,
                revisionId: historicalRevisionId,
                installationGeneration: '1',
                sourceDraftVersion: draftVersion,
                idempotencyKey: key,
              },
              occurredAt,
              availableAt: occurredAt,
              retentionClass: 'publication-intent',
              purgeAfter: new Date(occurredAt.getTime() + 180 * 86400000),
            }),
          );
          await core.commands.complete(tx, identity, `${historicalRevisionId}:optional`);
        });
      }
      await save('required');
      const same = await (await publish('m5-018-same-mode')).json();
      assert.equal(same.state, 'ACTIVE');
      const sameEvidence = required(await activation.read({ shopId, configId, operationId: same.revisionId })).evidence;
      assert.equal(required(sameEvidence).version, 'm5-activation-evidence-v3');
      assert.equal(required(sameEvidence).admissionClass, 'SAME_MODE');
      assert.equal(required(sameEvidence).hold, null);
      assert.equal(mutationCount, 2);
      const historicalOptional = await save('optional');
      await historicalOptionalIntent(historicalOptional, 'm5-018-mode-change');
      const changed = await (await publish('m5-018-mode-change')).json();
      assert.equal(changed.state, 'ACTIVE');
      const changedEvidence = required(
        required(await activation.read({ shopId, configId, operationId: changed.revisionId })).evidence,
      );
      assert.equal(required(changedEvidence).admissionClass, 'MODE_CHANGE');
      assert.equal(required(changedEvidence.hold).version, 'm5-availability-hold-v3');
      assert.equal(mutationCount, 4);
      assert.deepEqual(await core.configs.getValidatedPublishedRevision(shopId, revisionId), original);
      if (ending.startsWith('active-')) {
        if (ending === 'active-drift')
          cells.set('policy', { ...cells.get('policy'), value: 'foreign-provider-policy' });
        else if (ending === 'active-epoch-drift') {
          await lifecycle.incrementEpoch({ scope, commandKey: 'm5-018-epoch-change', requestDigest: 'e'.repeat(64) });
        } else if (ending === 'active-destroyed-key') {
          await lifecycle.revoke(scope, 7, 'm5-018-revocation', 'Synthetic expired key');
          await lifecycle.destroy(scope, 7);
        } else {
          await lifecycle.createPending({
            scope,
            keyId: 8,
            firstDay: 20000,
            lastDay: 30000,
            seed: Buffer.alloc(32, 3),
          });
        }
        const drift = await (await publish('m5-018-mode-change')).json();
        assert.equal(drift.state, 'OPERATOR_HOLD');
        assert.equal(
          required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config).publication.state,
          'OPERATOR_HOLD',
        );
        const held = await core.configs.getCurrentPublication(shopId, configId);
        assert.equal(required(held).phase, 'active', 'Historical terminal phase/evidence is preserved');
        assert.equal(required(held).reconciliationKind, 'OPERATOR_HOLD');
        assert.equal((await publish('m5-018-drift-new-request')).status, 409);
        assert.equal(
          required(await core.configs.getCurrentPublication(shopId, configId)).operationId,
          changed.revisionId,
        );
        assert.equal((await (await publish('m5-018-mode-change')).json()).state, 'OPERATOR_HOLD');
        assert.deepEqual(
          required(await activation.read({ shopId, configId, operationId: changed.revisionId })).evidence,
          changedEvidence,
        );
        assert.equal(mutationCount, 4, 'Drift is observed without redispatch or availability mutation');
        assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, changed.revisionId);
        return;
      }
      await save('required');
      releaseReady = false;
      const waiting = await (await publish('m5-018-release-blocked')).json();
      assert.equal(waiting.state, 'ACTIVATION_WAITING_RELEASE');
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, changed.revisionId);
      const pendingView = await configs.read(actor, `gid://shopify/Product/${productId}`);
      assert.equal(required(pendingView.config).publication.revisionId, waiting.revisionId);
      // The historical optional version is live, but customization is not.
      assert.equal(required(pendingView.config).publication.activeRevisionId, null);
      eligible = false;
      assert.equal((await publish('m5-018-release-blocked')).status, 422);
      assert.equal(mutationCount, 4);
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, changed.revisionId);
    } finally {
      await core.close();
    }
  });
