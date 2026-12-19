import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdminReadCredentialSource, SigningKeyLifecycle } from '@insignia/application';
import { createDemandDrivenReleaseReader } from '@insignia/shopify';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createProductionBuyerServices } from '../../../apps/web/src/server/buyer/production.ts';
import { createSignerClient } from '../../../apps/web/src/server/signer-client.ts';
import { fixture } from '../../../apps/web/test/support/buyer-fixture.mts';
import { credentialLifecycle } from '../../../apps/worker/src/handlers.ts';
import { createSignerServer } from '../../../apps/worker/src/signer/server.ts';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { createDurableCore } from '../dist/durable-core.js';
import { createSignerKeyStore } from '../dist/signer-store.js';

// Diagnostic only: real PostgreSQL repositories and production buyer composition;
// all Shopify/provider facts and release identity are explicitly synthetic.
describe.runIf(Boolean(process.env.DATABASE_URL))('production buyer acceptance composition', () => {
  for (const mode of [
    'current',
    'missing-release',
    'near-expiry',
    'credential-expiring-after-preparation',
    'release-expired-after-preparation',
    'release-mismatched-and-expired-after-preparation',
    'price-drift-before-acceptance',
    'price-drift-after-preparation',
    'entitlement-failure-during-acceptance',
    'renewal',
    'artwork-erased-after-preparation',
    'renewal-artwork-erased-after-preparation',
  ] as const) {
    it(`qualifies reviewed proposal acceptance with ${mode}`, async () => {
      const cleanup: (() => Promise<void>)[] = [];
      const f = await fixture({ after: (fn: () => Promise<void>) => cleanup.push(fn) }, { clock: () => new Date() });
      const keys = { currentKeyId: 'composition', keys: { composition: Buffer.alloc(32, 23) } };
      // The signing fence (acceptance or renewal) the current async context runs in, if any.
      const fence = new AsyncLocalStorage<'acceptance' | 'renewal'>();
      // Provider IO, credential acquisition, release reads and pool checkouts observed inside a fence (#386, #390).
      const fenceReads: string[] = [];
      const noteRead = (name: string) => {
        const inside = fence.getStore();
        if (inside) fenceReads.push(`${inside}:${name}`);
      };
      const corePool = new Pool({
        connectionString: process.env.DATABASE_URL,
        max: 8,
        options: '-c lock_timeout=500ms -c statement_timeout=2000ms',
      });
      // The fence holder already has its connection; a stored read inside it that checks out
      // another pool connection is unrouted and can starve behind lock waiters (#381).
      const connect = corePool.connect.bind(corePool);
      corePool.connect = ((...args: unknown[]) => {
        noteRead('pool-connect');
        return Reflect.apply(connect, corePool, args);
      }) as typeof corePool.connect;
      const core = createDurableCore(corePool, { credentialKeys: keys });
      const append = new Pool({
        connectionString: process.env.DATABASE_URL,
        max: 1,
        options: '-c lock_timeout=500ms -c statement_timeout=2000ms',
      });
      // The server owns a long-lived core. This fixture must let rejected
      // parallel reads finish before destroying its short-lived database pool.
      const pendingReads = new Set<Promise<unknown>>();
      const trackRead = <T>(read: Promise<T>): Promise<T> => {
        pendingReads.add(read);
        void read.then(
          () => pendingReads.delete(read),
          () => pendingReads.delete(read),
        );
        return read;
      };
      let refreshes = 0,
        fenceEntries = 0,
        signatures = 0;
      const credentialErrors: unknown[] = [];
      try {
        await f.pool.query('UPDATE shops SET shop_domain=$2 WHERE shop_id=$1', [f.shopId, `${f.shopId}.myshopify.com`]);
        const scope = await core.tenants.getActiveAuthorizationScope({ shopId: f.shopId, installationGeneration: '1' });
        if (!scope) throw new Error('fixture scope missing');
        const lifecycle = new SigningKeyLifecycle(core.signingKeys, keys);
        await lifecycle.createPending({ scope, keyId: 8, firstDay: 20000, lastDay: 21000, seed: Buffer.alloc(32, 19) });
        await lifecycle.activate(scope, 8);
        const publicConfig = await lifecycle.desiredPublicConfig(scope);
        await core.credentials.install({
          ...scope,
          pair: {
            accessToken: 'synthetic-access',
            refreshToken: 'synthetic-refresh',
            scopes: 'read_products',
            accessExpiresAt: new Date(Date.now() + 3600000),
            refreshExpiresAt: new Date(Date.now() + 86400000),
          },
        });
        let accepting = false;
        // Entitlement binding reads provider scope independently from credentials.
        const getProviderScope = core.tenants.getActiveProviderScope.bind(core.tenants);
        core.tenants.getActiveProviderScope = (target) => trackRead(getProviderScope(target));
        const getScope = core.tenants.getActiveAuthorizationScope.bind(core.tenants);
        core.tenants.getActiveAuthorizationScope = (target) => trackRead(getScope(target));
        const acquire = core.credentials.acquire.bind(core.credentials);
        core.credentials.acquire = async (input) => {
          try {
            return await acquire(input);
          } catch (error) {
            credentialErrors.push(error);
            throw error;
          }
        };
        const credentials = createAdminReadCredentialSource({
          tenants: core.tenants,
          credentials: credentialLifecycle(core),
          refresh: {
            refresh: async () => {
              refreshes++;
              return {
                schemaVersion: 'm3-offline-credential-v1',
                accessToken: 'synthetic-new-access',
                refreshToken: 'synthetic-new-refresh',
                scopes: 'read_products',
                accessExpiresAt: new Date(Date.now() + 3600000),
                refreshExpiresAt: new Date(Date.now() + 86400000),
              };
            },
          },
        });
        const acquireActive = credentials.acquire.bind(credentials);
        credentials.acquire = (target) => {
          noteRead('credential');
          return trackRead(acquireActive(target));
        };
        const query = { transform: 'synthetic-transform-input', validation: 'synthetic-validation-input' };
        const hash = (value: string) => createHash('sha256').update(value).digest('hex');
        const build = {
          schemaVersion: 1 as const,
          shopId: f.shopId,
          installationGeneration: '1',
          appClientId: 'synthetic-app',
          sourceCommit: 'a'.repeat(40),
          appVersionRef: PRODUCTION.activeVersionRef,
          devPreviewRef: null,
          transform: {
            functionId: 'synthetic-transform',
            handle: 'insignia-experimental-v2-transform',
            apiType: 'cart_transform' as const,
            apiVersion: '2026-07',
            inputQuerySha256: hash(query.transform),
            wasmSha256: 'b'.repeat(64),
          },
          validation: {
            functionId: 'synthetic-validation',
            handle: 'insignia-experimental-v2-validation',
            apiType: 'cart_checkout_validation' as const,
            apiVersion: '2026-07',
            inputQuerySha256: hash(query.validation),
            wasmSha256: 'c'.repeat(64),
          },
        };
        const releaseObservedAt = Date.now();
        const record = {
          version: 'm5-trusted-release-v1' as const,
          recordId: randomUUID(),
          activeAppVersionRef: build.appVersionRef,
          attestation: {
            ...build,
            evidenceKind: 'RELEASE_BOUND' as const,
            observedAt: new Date(releaseObservedAt).toISOString(),
            expiresAt: new Date(releaseObservedAt + 30000).toISOString(),
          },
        };
        let missing = false;
        let collections = 0;
        let amount = '10.00';
        let appendError: unknown;
        const reader = createDemandDrivenReleaseReader({
          records: {
            read: async () =>
              missing
                ? null
                : {
                    record,
                    expectedBuild: build,
                    activeVersionEvidenceSha256: 'd'.repeat(64),
                    evidenceDigest: 'e'.repeat(64),
                  },
          },
          binding: {
            ...build,
            authorizationGeneration: scope.authorizationGeneration,
            authorizationEpoch: scope.authorizationEpoch,
            externalInstallationId: 'synthetic-installation',
          },
          releaseProfile: PRODUCTION.name,
          isCurrent: async () => {},
          deadline: () => Date.now() + 10000,
          collector: {
            collect: async ({ requestId }) => {
              noteRead('release-collect');
              collections++;
              try {
                // Same real FK boundary as release-append.mjs; no provider or native effects.
                await append.query(
                  `INSERT INTO trusted_release_records(record_id,shop_id,installation_generation,app_client_id,
                active_app_version_ref,expected_build,trusted_record,active_version_observed_at,active_version_evidence_sha256,evidence_digest)
                VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9)`,
                  [
                    record.recordId,
                    f.shopId,
                    build.appClientId,
                    build.appVersionRef,
                    build,
                    record,
                    record.attestation.observedAt,
                    'd'.repeat(64),
                    'e'.repeat(64),
                  ],
                );
                missing = false;
                return { requestId, recordId: record.recordId, state: 'COMPLETE' as const };
              } catch (error) {
                appendError = error;
                throw error;
              }
            },
          },
        });
        const shopGid = `gid://shopify/Shop/${scope.shopifyShopId}`;
        // Signing goes through a real signer process boundary (Unix socket); web holds no key.
        const signerStore = createSignerKeyStore(new Pool({ connectionString: process.env.DATABASE_URL, max: 2 }));
        const signerDirectory = await mkdtemp(join(tmpdir(), 'insignia-composition-signer-'));
        const signerServer = createSignerServer({ store: signerStore.store, ring: keys });
        await new Promise<void>((resolve) => signerServer.listen(join(signerDirectory, 'signer.sock'), resolve));
        cleanup.push(async () => {
          await new Promise<void>((resolve) => signerServer.close(() => resolve()));
          await signerStore.close();
          await rm(signerDirectory, { recursive: true, force: true });
        });
        const signerClient = createSignerClient({ socketPath: join(signerDirectory, 'signer.sock') });
        const services = createProductionBuyerServices({
          core,
          signer: {
            ...signerClient,
            authorizationSigner(keyScope, beforeSign) {
              const signer = signerClient.authorizationSigner(keyScope, beforeSign);
              return {
                async signWholeQuote(input) {
                  const result = await signer.signWholeQuote(input);
                  signatures++;
                  return result;
                },
              };
            },
          },
          env: {
            SHOPIFY_CLIENT_ID: build.appClientId,
            SHOPIFY_CLIENT_SECRET: 'synthetic-private-secret',
            APP_URL: 'https://synthetic.invalid',
            ARTWORK_PROXY_PATH_PREFIX: '/apps/insignia',
            INSIGNIA_SHOPIFY_APP_ID: '7',
            INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
          },
          entitlementPolicy: {
            policyVersion: 'synthetic',
            maxAgeMs: 300000,
            plans: [
              {
                planHandle: 'synthetic-plan',
                billing: 'recurring-only',
                policyId: 'synthetic',
                features: [],
              },
            ],
          },
          // Synthetic qualification isolates actual PostgreSQL acceptance/lock behavior;
          // it does not enable EUR or claim a native primary-Market observation.
          leanContext: {
            async assertSupported(target) {
              expect(target.tenant.shopId).toBe(f.shopId);
              expect(target.tenant.installationGeneration).toBe('1');
              expect(target.country).toBe('NL');
              expect(target.marketId).toBe('42');
              expect(target.currency).toBe('EUR');
              expect(target.shopCurrency).toBe('EUR');
            },
          },
          credentials,
          maxObservationAgeMs: 30000,
          expectedFunctions: { appKey: build.appClientId },
          artifactPorts: {
            expectedBuild: {
              read: async (scope) => {
                noteRead('release-read');
                return (
                  (await reader.read({ scope, expectedActiveAppVersionRef: build.appVersionRef, now: new Date() }))
                    ?.expectedBuild ?? null
                );
              },
            },
            trustedEvidence: {
              read: async (scope) => {
                noteRead('release-read');
                return (
                  (await reader.read({ scope, expectedActiveAppVersionRef: build.appVersionRef, now: new Date() }))
                    ?.record.attestation ?? null
                );
              },
            },
          },
          readSubscription: async () => {
            noteRead('subscription');
            if (mode === 'entitlement-failure-during-acceptance' && accepting)
              throw new Error('Synthetic entitlement failure');
            return {
              schemaVersion: 'm4-active-subscription-v1',
              sourceApiVersion: '2026-07',
              appId: 'gid://shopify/App/7',
              shopId: shopGid,
              observedAt: new Date().toISOString(),
              active: true,
              billingPeriod: 'EVERY_30_DAYS',
              cancelAtEndOfCycle: false,
              trialEndsAt: new Date(Date.now() + 86400000).toISOString(),
              currentBillingCycle: null,
              pendingUpdate: null,
              items: [
                {
                  handle: 'synthetic-plan',
                  price: {
                    kind: 'flat',
                    providerTypename: 'FlatRatePrice',
                    active: false,
                    currency: 'USD',
                    amount: '0.00',
                  },
                  usage: null,
                  discount: null,
                },
              ],
            };
          },
          readVariantAvailability: async (target) => {
            const observedAt = Date.now();
            return {
              ...target,
              observedAt: new Date(observedAt).toISOString(),
              freshUntil: new Date(observedAt + 300000).toISOString(),
              variants: [{ id: 'gid://shopify/ProductVariant/222', available: true }],
            };
          },
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            noteRead(`provider:${String(body.query).match(/query\s+(\w+)/)?.[1] ?? 'unknown'}`);
            let data: unknown;
            if (body.query.includes('InsigniaShopContext'))
              data = { shop: { id: shopGid, currencyCode: 'EUR', ianaTimezone: 'UTC' } };
            else if (body.query.includes('InsigniaAvailabilityProduct'))
              data = {
                product: {
                  id: `gid://shopify/Product/${f.productId}`,
                  status: 'ACTIVE',
                  variants: { nodes: [{ id: 'gid://shopify/ProductVariant/222' }], pageInfo: { hasNextPage: false } },
                },
              };
            else if (body.query.includes('M5001Product'))
              data = {
                product: {
                  id: `gid://shopify/Product/${f.productId}`,
                  title: 'Synthetic product',
                  status: 'ACTIVE',
                  featuredMedia: null,
                  variants: {
                    nodes: [
                      {
                        id: 'gid://shopify/ProductVariant/222',
                        title: 'Synthetic variant',
                        selectedOptions: [],
                        image: null,
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              };
            else if (body.query.includes('InsigniaVariantContext'))
              data = {
                nodes: [
                  {
                    __typename: 'ProductVariant',
                    id: 'gid://shopify/ProductVariant/222',
                    product: { id: `gid://shopify/Product/${f.productId}` },
                    contextualPricing: { price: { amount, currencyCode: 'EUR' } },
                  },
                ],
              };
            else if (body.query.includes('InsigniaReadPublicConfig'))
              data = {
                shop: {
                  id: shopGid,
                  field: {
                    owner: { id: shopGid },
                    namespace: 'app--7',
                    key: 'insignia_public_config_v2',
                    type: 'json',
                    value: publicConfig.value,
                    compareDigest: 'f'.repeat(64),
                  },
                },
              };
            else if (body.query.includes('InsigniaOwnedFunctions'))
              data = {
                shop: { id: shopGid },
                shopifyFunctions: {
                  nodes: [build.transform, build.validation].map((item) => ({
                    id: item.functionId,
                    handle: item.handle,
                    appKey: build.appClientId,
                    apiVersion: item.apiVersion,
                    apiType: item.apiType,
                    inputQuery: item.apiType === 'cart_transform' ? query.transform : query.validation,
                  })),
                  pageInfo: { hasNextPage: false },
                },
                cartTransforms: {
                  nodes: [
                    {
                      id: 'synthetic-transform-installation',
                      functionId: build.transform.functionId,
                      blockOnFailure: true,
                    },
                  ],
                  pageInfo: { hasNextPage: false },
                },
                validations: {
                  nodes: [
                    {
                      id: 'synthetic-validation-installation',
                      enabled: true,
                      blockOnFailure: true,
                      shopifyFunction: {
                        id: build.validation.functionId,
                        handle: build.validation.handle,
                        appKey: build.appClientId,
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false },
                },
              };
            else throw new Error(`Unexpected synthetic read: ${body.query.slice(0, 60)}`);
            return Response.json({ data });
          },
        });
        const proposal = await services.propose(f.scope, f.body);
        const artwork = f.body.groups[0]?.design.placements[0]?.artwork;
        if (artwork?.kind !== 'revision') throw new Error('fixture artwork missing');
        // The state a committed customer-privacy erasure leaves (customer_privacy_fence_asset).
        const eraseArtwork = () =>
          f.pool.query(
            "UPDATE artwork_assets SET state='DELETING',updated_at=clock_timestamp() WHERE shop_id=$1 AND asset_id=$2",
            [f.shopId, artwork.revisionId],
          );
        if (mode === 'missing-release') missing = true;
        if (mode === 'near-expiry')
          await f.pool.query(
            "UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '20 seconds' WHERE shop_id=$1",
            [f.shopId],
          );
        if (mode === 'price-drift-before-acceptance') amount = '11.00';
        const accept = core.acceptedQuotes.accept.bind(core.acceptedQuotes);
        core.acceptedQuotes.accept = async (input, commit) => {
          fenceEntries++;
          // Changes after the single pre-fence provider pass. Provider facts are not re-read under
          // the lock (owner decision 10 Nov 2026); stored release freshness is applied at signing.
          if (mode === 'credential-expiring-after-preparation')
            await f.pool.query(
              "UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '20 seconds' WHERE shop_id=$1",
              [f.shopId],
            );
          if (
            (mode === 'release-expired-after-preparation' ||
              mode === 'release-mismatched-and-expired-after-preparation') &&
            fenceEntries === 1
          ) {
            // Lapse after the pre-fence observations completed, before the signing instant.
            await new Promise((resolve) => setTimeout(resolve, 5));
            record.attestation.expiresAt = new Date(Date.now() - 1).toISOString();
          }
          // A changed release is a mismatch whether or not it has also lapsed: never retryable (#345).
          if (mode === 'release-mismatched-and-expired-after-preparation')
            record.attestation.sourceCommit = 'f'.repeat(40);
          if (mode === 'price-drift-after-preparation') amount = '11.00';
          // Committed after the pre-fence artwork read, before the fence: noticed at signing (#390).
          if (mode === 'artwork-erased-after-preparation') await eraseArtwork();
          return accept(input, () => fence.run('acceptance', commit));
        };
        const shopRows = async () =>
          (
            await f.pool.query(
              `SELECT (SELECT count(*) FROM accepted_quotes WHERE shop_id=$1)::int AS quotes,
                (SELECT count(*) FROM quote_authorization_sets WHERE shop_id=$1)::int AS sets`,
              [f.shopId],
            )
          ).rows[0];
        try {
          const acceptanceKey = randomUUID();
          const rowsBefore = await shopRows();
          accepting = true;
          const acceptance = services.accept(f.scope, proposal.proposalId, {
            hash: proposal.hash,
            idempotencyKey: acceptanceKey,
          });
          if (
            mode === 'release-expired-after-preparation' ||
            mode === 'release-mismatched-and-expired-after-preparation' ||
            mode === 'price-drift-before-acceptance' ||
            mode === 'entitlement-failure-during-acceptance' ||
            mode === 'artwork-erased-after-preparation'
          ) {
            if (mode === 'price-drift-before-acceptance')
              await expect(acceptance).rejects.toMatchObject({ acceptanceOutcome: 'declined' });
            // Lapsed between the pre-fence read and signing: a retryable class, never a mismatch (#345).
            else if (mode === 'release-expired-after-preparation')
              await expect(acceptance).rejects.toMatchObject({ name: 'ReleaseEvidenceExpiredError' });
            // The stored artwork check inside the fence maps to the buyer's re-upload answer (#358), not 503.
            else if (mode === 'artwork-erased-after-preparation')
              await expect(acceptance).rejects.toMatchObject({ name: 'BuyerRejectedError', code: 'ARTWORK_EXPIRED' });
            else if (mode === 'release-mismatched-and-expired-after-preparation')
              await expect(acceptance).rejects.toMatchObject({
                name: 'Error',
                message: 'Function artifact evidence invalid or mismatched',
              });
            else await expect(acceptance).rejects.toThrow();
            expect(fenceEntries).toBe(
              mode === 'release-expired-after-preparation' ||
                mode === 'release-mismatched-and-expired-after-preparation' ||
                mode === 'artwork-erased-after-preparation'
                ? 1
                : 0,
            );
            expect(signatures).toBe(0);
            // Refused before signing: no accepted quote or authorization set was stored for the shop.
            if (mode === 'artwork-erased-after-preparation') expect(await shopRows()).toEqual(rowsBefore);
            if (mode === 'price-drift-before-acceptance') {
              amount = '10.00';
              const retainedRead = core.buyers.getProposal;
              core.buyers.getProposal = async () => {
                throw new Error('Synthetic retained read unavailable');
              };
              try {
                await expect(
                  services.accept(f.scope, proposal.proposalId, { hash: proposal.hash, idempotencyKey: acceptanceKey }),
                ).rejects.toMatchObject({ acceptanceOutcome: 'declined' });
              } finally {
                core.buyers.getProposal = retainedRead;
              }
            }
            expect(credentialErrors).toEqual([]);
            expect(refreshes).toBe(0);
            const persisted = await f.pool.query('SELECT quote_id FROM accepted_quotes WHERE shop_id=$1', [f.shopId]);
            expect(persisted.rows).toEqual([]);
            const applications = await f.pool.query('SELECT application_id FROM cart_applications WHERE shop_id=$1', [
              f.shopId,
            ]);
            expect(applications.rows).toEqual([]);
            if (mode === 'release-expired-after-preparation') {
              // Nothing was signed or stored: the BUSY retry of the same key reads a fresh record and signs.
              const renewedAt = Date.now();
              record.attestation.observedAt = new Date(renewedAt).toISOString();
              record.attestation.expiresAt = new Date(renewedAt + 30000).toISOString();
              const retried = await services.accept(f.scope, proposal.proposalId, {
                hash: proposal.hash,
                idempotencyKey: acceptanceKey,
              });
              expect(retried.quoteId).toBeTruthy();
              expect(fenceEntries).toBe(2);
            }
          } else {
            const accepted = await acceptance;
            expect(accepted.quoteId).toBeTruthy();
            if (mode === 'current') {
              const retry = () =>
                services.accept(f.scope, proposal.proposalId, {
                  hash: proposal.hash,
                  idempotencyKey: acceptanceKey,
                });
              // A lost success acknowledgement and duplicate arrivals recover the original receipt/application.
              expect(await Promise.all([retry(), retry()])).toEqual([accepted, accepted]);
              const link = core.buyers.linkQuote;
              core.buyers.linkQuote = async () => {
                throw new Error('synthetic postcommit link failure');
              };
              try {
                await expect(retry()).rejects.toThrow('synthetic postcommit link failure');
              } finally {
                core.buyers.linkQuote = link;
              }
              expect(await retry()).toEqual(accepted);
            }
            expect(refreshes).toBe(mode === 'near-expiry' ? 1 : 0);
            // Renewal prices and observes readiness before its fence, like acceptance; inside it only
            // stored-fact checks and signing run, so no shared release read can start there (#386).
            const renew = core.renewalQuotes.renew.bind(core.renewalQuotes);
            core.renewalQuotes.renew = async (input, commit) => {
              if (mode === 'renewal-artwork-erased-after-preparation') await eraseArtwork();
              return renew(input, () => fence.run('renewal', commit));
            };
            if (mode === 'renewal-artwork-erased-after-preparation') {
              const signed = signatures;
              const sets = () =>
                f.pool.query('SELECT set_id FROM quote_authorization_sets WHERE shop_id=$1', [f.shopId]);
              const before = (await sets()).rows;
              await expect(
                services.renew(f.scope, accepted.quoteId, { ...f.body, idempotencyKey: randomUUID() }),
              ).rejects.toMatchObject({ name: 'BuyerRejectedError', code: 'ARTWORK_EXPIRED' });
              expect(signatures).toBe(signed);
              expect((await sets()).rows).toEqual(before);
            }
            if (mode === 'renewal') {
              const renewalKey = randomUUID();
              const renewed = await services.renew(f.scope, accepted.quoteId, {
                ...f.body,
                idempotencyKey: renewalKey,
              });
              expect(renewed.quoteId).toBe(accepted.quoteId);
              expect(renewed.setId).not.toBe(accepted.setId);
              // Idempotent replay returns the stored renewal without signing again.
              expect(
                (await services.renew(f.scope, accepted.quoteId, { ...f.body, idempotencyKey: renewalKey })).setId,
              ).toBe(renewed.setId);
            }
            if (mode === 'price-drift-after-preparation') expect(accepted.buckets.length).toBeGreaterThan(0);
          }
          expect(collections).toBe(mode === 'missing-release' ? 1 : 0);
          // No provider request, credential acquisition, release read or second pool connection inside either fence.
          expect(fenceReads).toEqual([]);
        } catch (error) {
          if (appendError) console.error('Synthetic release append error', appendError);
          if (credentialErrors.length) console.error('Synthetic credential errors', credentialErrors);
          throw error;
        }
      } finally {
        // A completed scope read can start its credential read; drain to quiescence.
        while (pendingReads.size) await Promise.allSettled([...pendingReads]);
        await Promise.all([core.close(), append.end()]);
        for (const close of cleanup.reverse()) await close();
      }
    }, 15000);
  }
});
