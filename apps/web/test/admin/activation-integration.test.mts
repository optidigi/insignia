import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';

type Remote = Parameters<DurableCore['productionPublications']['create']>[0]['remote'];

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { ExpectedFunctionBuild, FunctionArtifactIdentity } from '@insignia/application';
import { newOutboxEvent, SigningKeyLifecycle } from '@insignia/application';
import { createDurableCore, sha256CanonicalJson } from '@insignia/database';
import { createFunctionOwnershipReconciler } from '@insignia/shopify';
import { Pool } from 'pg';
import { ensureStoreFunctions } from '../../src/server/admin/function-automatic.ts';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { createPublicationActivation } from '../../src/server/admin/publication-activation.ts';
import { createPublicationPreparation } from '../../src/server/admin/publication-preparation.ts';
import { createServerActivationReadiness } from '../../src/server/admin/release-evidence.ts';
import { storeFunctionsStatus } from '../../src/server/admin/store-functions.ts';
import { adminServices, createProductionConfigService, required } from './support/fixtures.mts';
import { expected as expectedFunctions, tenant as functionTenant, store } from './support/function-store.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';

const database = process.env.DATABASE_URL;
for (const ending of ['release-blocked', 'interrupted', 'continued-in-two-tabs', 'taken-off', 'functions-changed'])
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
        lastDay: 30000,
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
      let writes = 0;
      // The server stops right after this write: Shopify has it, and nothing is recorded about it.
      let stopAtWrite = 0;
      // The release record is gone once the first field is written, so the publish waits at its last step.
      let loseRelease = ending === 'continued-in-two-tabs';
      // The merchant changes the store's checkout Functions during a publish, at this write or at the next read.
      const otherApp = { transform: true, validation: true, otherAppTransform: false };
      const functions = store(otherApp);
      const functionsNow = () =>
        createFunctionOwnershipReconciler({
          transport: functions.transport,
          clock: () => new Date(functions.clock.now),
        }).readDeployments(functionTenant, expectedFunctions);
      let changeAt: number | 'read' | null = null;
      const changeFunctions = () => {
        changeAt = null;
        functions.state.validation = { ...required(functions.state.validation), blockOnFailure: false };
        otherApp.otherAppTransform = true;
      };
      const remote: Remote = {
        read: async (target) => {
          if (changeAt === 'read') changeFunctions();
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
          if (loseRelease) releaseReady = false;
          if (++writes === changeAt) changeFunctions();
          if (writes === stopAtWrite) throw new Error('Synthetic server stop');
          return { observed };
        },
      };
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
      let releaseReady = true;
      let eligible = true;
      let shopCurrency = 'USD';
      let isGiftCard: true | undefined;
      const readiness = createServerActivationReadiness(
        {
          expectedBuild: { read: async () => build },
          observeFunctions: async () => {
            const { transform, validation } = await functionsNow();
            return { transform, validation, observation };
          },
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
            ? {
                id: gid,
                title: 'Synthetic admin shirt',
                status: 'ACTIVE' as const,
                imageUrl: null,
                variants: [],
                isGiftCard,
              }
            : null,
        shopCurrency: async () => shopCurrency,
      };
      const authority = {
        verify: async () => {
          const { transform, validation } = await functionsNow();
          return transform === 'present' && validation === 'present';
        },
        mayWrite: () => true,
      };
      const sessions = { active: async () => {}, grant: () => ({}), sessionToken: () => null, timeZone: () => 'UTC' };
      const gated = createPublicationActivation({
        core: { ...core, productionActivations: { create: () => activation } },
        app: { appId, appClientId: clientId },
        sessions,
        authority,
        readiness,
      } as unknown as Parameters<typeof createPublicationActivation>[0]);
      const preparePublication = createPublicationPreparation({
        storeFunctions: {
          check: async (_actor, mode) =>
            storeFunctionsStatus(
              await ensureStoreFunctions({
                tenant: functionTenant,
                expected: expectedFunctions,
                transport: functions.transport,
                clock: () => new Date(functions.clock.now),
                verifyAuthority: async () => new Date(functions.clock.now + 25_000),
                mode: mode === 'draft' ? 'draft' : 'publish',
              }),
            ),
        },
        authority,
        sessions: sessions as unknown as Parameters<typeof createPublicationPreparation>[0]['sessions'],
        signing: { owner: null, automatic: null },
        onStopped: () => {},
      });
      const configs = createProductionConfigService({
        core,
        catalog,
        eligibility: async () => ({ allowed: eligible, reason: eligible ? null : 'Synthetic feature revoked' }),
        publication: (actor) => gated(actor).publications,
        activation: gated,
        preparePublication,
        capturePublicationPreviews: (actor, input) => captureSyntheticPublicationPreviews(core, actor, input),
      });
      const services = adminServices({
        appOrigin: 'https://synthetic.example',
        authenticate: async () => actor,
        catalog,
        configs,
      });
      let draftVersion = '1';
      const evidenceOf = async (operation: string) =>
        (
          await pool.query('SELECT evidence FROM m5_activation_evidence WHERE shop_id=$1 AND operation_id=$2', [
            shopId,
            operation,
          ])
        ).rows[0]?.evidence;
      const quietNow = () =>
        pool.query(`BEGIN; SET LOCAL session_replication_role='replica';
          UPDATE m5_current_publication_pointer SET updated_at=updated_at-interval '20 seconds' WHERE shop_id='${shopId}';
          UPDATE m4_publication_progress SET updated_at=updated_at-interval '20 seconds' WHERE shop_id='${shopId}'; COMMIT`);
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
      if (ending === 'interrupted') {
        // A first publish, a take-off and a publish after it. Each stops after every one of its writes; another tab
        // sees that and continues it at once with what the server tells it.
        const view = async () => required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config);
        for (const [action, expected] of [
          ['publish', 4],
          ['take-off', 3],
          ['publish', 3],
        ] as const) {
          const key = `interrupted-${action}-${writes}`;
          const before = writes;
          let requestKey = key;
          for (stopAtWrite = before + 1; stopAtWrite <= before + expected; stopAtWrite++) {
            assert.equal((await publish(requestKey, action)).status, 503);
            assert.equal((await view()).publication.quiet, false, 'its own tab may still be sending it');
            assert.equal((await publish('another-request')).status, 409);
            await quietNow();
            const stopped = (await view()).publication;
            assert.equal(stopped.quiet, true);
            assert.equal(stopped.takingOff, action === 'take-off' ? true : undefined);
            requestKey = required(stopped.requestKey);
            assert.equal(requestKey, key);
          }
          stopAtWrite = 0;
          const finished = await publish(requestKey, action);
          assert.equal((await finished.json()).state, 'ACTIVE');
          assert.equal(writes, before + expected, 'no write is repeated');
          assert.equal((await view()).publication.state, action === 'publish' ? 'ACTIVE' : 'DRAFT');
          assert.equal(String(cells.get('policy').value).split(':')[2], action === 'publish' ? 'required' : 'optional');
        }
        return;
      }
      if (ending === 'functions-changed') {
        const refusal = async (response: Response) => {
          const { code, noEffect, readyAt } = await response.json();
          return { status: response.status, code, noEffect, readyAt };
        };
        const unavailable = {
          status: 422,
          code: 'STORE_FUNCTIONS_UNAVAILABLE',
          noEffect: undefined,
          readyAt: undefined,
        };
        for (const [action, expected] of [
          ['publish', 4],
          ['take-off', 3],
        ] as const) {
          const key = `functions-${action}`;
          const before = writes;
          // Before its first write, after each write, and between its last two steps.
          for (const [at, written] of [
            ['read', 0],
            ...Array.from({ length: expected }, (_, index) => [before + index + 1, index + 1] as const),
            ['read', expected],
          ] as const) {
            changeAt = at;
            assert.deepEqual(await refusal(await publish(key, action)), unavailable, `${action} ${at}`);
            assert.equal(writes, before + written);
            // Another app's cart transform is the owner's to remove: nothing repairs it, and nothing is written.
            const repairs = functions.writes.length;
            assert.deepEqual(await refusal(await publish(key, action)), unavailable);
            assert.deepEqual([writes, functions.writes.length], [before + written, repairs]);
            // Only the changed rule is left, which the next Continue repairs.
            otherApp.otherAppTransform = false;
          }
          assert.equal(
            required(await core.configs.getCurrentPublication(shopId, configId)).phase,
            'activation-pending',
          );
          const repairs = functions.writes.length;
          assert.equal((await (await publish(key, action)).json()).state, 'ACTIVE');
          assert.deepEqual(functions.writes.slice(repairs), ['function_validation_block']);
          assert.equal(writes, before + expected, 'no field is written twice');
        }
        // Both Functions are gone: Continue creates them, and says from when they can block.
        changeAt = writes + 1;
        const key = 'functions-removed';
        assert.equal((await publish(key)).status, 422);
        otherApp.otherAppTransform = false;
        functions.state.transform = functions.state.validation = null;
        const readyAt = new Date(functions.clock.now + 30 * 60_000).toISOString();
        const preparing = { status: 422, code: 'STORE_PREPARING', noEffect: undefined, readyAt };
        assert.deepEqual(await refusal(await publish(key)), preparing);
        functions.clock.now += 31 * 60_000;
        assert.equal((await (await publish(key)).json()).state, 'ACTIVE');
        return;
      }
      const response = await publish('m5-018-first-publication');
      if (ending === 'continued-in-two-tabs') {
        // #1161: the publish stopped, and its tab is gone. Every other tab reads the same request from the server.
        const view = async () => required((await configs.read(actor, `gid://shopify/Product/${productId}`)).config);
        assert.equal(response.status, 422);
        assert.equal((await response.json()).code, 'PUBLICATION_UNAVAILABLE');
        loseRelease = false;
        releaseReady = true;
        const { draft, publication: stopped } = await view();
        const requestKey = required(stopped.requestKey);
        assert.equal(requestKey, 'm5-018-first-publication');
        assert.equal(stopped.sourceDraftVersion, '1');
        // It counts as stopped 20 seconds after its last record.
        assert.equal(stopped.quiet, false);
        await quietNow();
        assert.equal((await view()).publication.quiet, true);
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
        const before = writes;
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
        assert.equal(writes, before, 'Both only finish it: the fields were written before it waited');
        return;
      }
      assert.equal(response.status, 202);
      const result = await response.json();
      assert.equal(result.state, 'ACTIVE');
      operationId = revisionId = result.revisionId;
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, revisionId);
      const evidence = required(await evidenceOf(operationId));
      assert.equal(evidence.version, 'm5-activation-evidence-v3');
      assert.equal(evidence.decisionVersion, 3);
      assert.equal(writes, 4);
      if (process.env.M5_ACTIVATION_EXAMPLE_PATH)
        await writeFile(process.env.M5_ACTIVATION_EXAMPLE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
      assert.equal((await (await publish('m5-018-first-publication')).json()).revisionId, revisionId);
      assert.equal(writes, 4);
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
        await core.transactions.run((tx) => core.includedProducts.take(tx, scope, 1, productId));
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

        // One that never got to its first step lapses, and says so.
        remoteDown = true;
        await publish('take-off-0', 'take-off');
        remoteDown = false;
        await pool.query(
          `UPDATE m5_current_publication_pointer SET updated_at=now()-interval '11 minutes' WHERE shop_id=$1`,
          [shopId],
        );
        const lapsed = (await view()).publication;
        assert.deepEqual([lapsed.state, lapsed.takingOff, lapsed.inEffect], ['FAILED', true, true]);

        // A gift card published before this was refused can still be taken off, but not published.
        isGiftCard = true;
        const giftCard = await publish('publish-gift-card');
        assert.equal(giftCard.status, 422);
        assert.equal((await giftCard.json()).code, 'GIFT_CARD_UNSUPPORTED');

        // It stops before the end.
        loseRelease = true;
        const stopped = await publish('take-off-1', 'take-off');
        isGiftCard = undefined;
        assert.equal((await stopped.json()).code, 'PUBLICATION_UNAVAILABLE');
        const during = (await view()).publication;
        assert.equal(during.state, 'ACTIVATION_WAITING_RELEASE');
        assert.equal(during.takingOff, true);
        assert.equal(during.activeRevisionId, revisionId);
        assert.equal(during.requestKey, 'take-off-1');
        assert.equal((await publish('take-off-2', 'take-off')).status, 409);
        assert.equal((await publish('publish-meanwhile')).status, 409);

        // Any tab continues it as it continues a publish: with the same key.
        loseRelease = false;
        releaseReady = true;
        const finished = await publish('take-off-1');
        assert.equal(finished.status, 202);
        const done = await finished.json();
        assert.equal(done.state, 'ACTIVE');
        assert.equal(done.revisionId, during.revisionId);
        assert.equal(policy(), 'optional');
        const off = await view();
        assert.equal(off.publication.state, 'DRAFT');
        assert.equal(off.publication.activeRevisionId, null);
        assert.equal(off.publication.takingOff, undefined);
        assert.equal(off.draftVersion, '2');
        assert.equal(required(MerchantDraftSchema.parse(off.draft).labels?.placements).front, 'Newer name');
        assert.deepEqual(await included(), [], 'Its place is free as soon as the take-off is done');
        assert.equal(await effective(), null);
        assert.equal(await core.configs.hasPublished(shopId), false);
        assert.deepEqual(await core.configs.getValidatedPublishedRevision(shopId, revisionId), original);

        // A repeated answer changes nothing; there is nothing left to take off.
        const before = writes;
        assert.equal((await (await publish('take-off-1')).json()).revisionId, done.revisionId);
        assert.equal((await publish('take-off-3', 'take-off')).status, 409);
        assert.equal(writes, before);

        // The kept setup is published again.
        eligible = true;
        shopCurrency = 'USD';
        const again = await (await publish('publish-again')).json();
        assert.equal(again.state, 'ACTIVE');
        assert.equal(policy(), 'required');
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
      assert.ok(await evidenceOf(same.revisionId));
      const historicalOptional = await save('optional');
      await historicalOptionalIntent(historicalOptional, 'm5-018-mode-change');
      const changed = await (await publish('m5-018-mode-change')).json();
      assert.equal(changed.state, 'ACTIVE');
      assert.ok(await evidenceOf(changed.revisionId));
      assert.deepEqual(await core.configs.getValidatedPublishedRevision(shopId, revisionId), original);
      await save('required');
      loseRelease = true;
      assert.equal((await publish('m5-018-release-blocked')).status, 422);
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, changed.revisionId);
      const pendingView = await configs.read(actor, `gid://shopify/Product/${productId}`);
      const waiting = required(pendingView.config).publication;
      assert.equal(waiting.state, 'ACTIVATION_WAITING_RELEASE');
      // The historical optional version is live, but customization is not.
      assert.equal(required(pendingView.config).publication.activeRevisionId, null);
      // The plan ends meanwhile. What was started can be finished; a new publish is refused.
      eligible = false;
      loseRelease = false;
      releaseReady = true;
      assert.equal((await (await publish('m5-018-release-blocked')).json()).state, 'ACTIVE');
      assert.equal(required(await core.configs.getConfig(shopId, configId)).effectiveRevisionId, waiting.revisionId);
      assert.equal((await publish('m5-018-plan-ended')).status, 422);
    } finally {
      await core.close();
    }
  });
