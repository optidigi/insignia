import assert from 'node:assert/strict';
import type { ExpectedFunctionBuild, FunctionArtifactIdentity } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { createServerActivationReadiness } from '../../../src/server/admin/release-evidence.ts';

// TEST ONLY: injected synthetic premises, never a production release record or provider call.
export function createSyntheticActivation({
  core,
  appId,
  remote,
  shopId,
}: {
  core: DurableCore;
  appId: string;
  remote: Parameters<DurableCore['productionPublications']['create']>[0]['remote'];
  shopId: string;
}) {
  const now = () => new Date('2026-10-01T12:00:00.000Z');
  const appClientId = 'a'.repeat(32);
  const scope = { shopId, installationGeneration: '1', appClientId };
  const object = (kind: 'transform' | 'validation'): FunctionArtifactIdentity => ({
    functionId: `gid://shopify/ShopifyFunction/${kind === 'transform' ? '1' : '2'}`,
    handle: `synthetic-${kind}`,
    apiType: kind === 'transform' ? 'cart_transform' : 'cart_checkout_validation',
    apiVersion: '2026-07',
    inputQuerySha256: 'b'.repeat(64),
    wasmSha256: 'c'.repeat(64),
  });
  const build: ExpectedFunctionBuild = {
    ...scope,
    schemaVersion: 1,
    sourceCommit: 'd'.repeat(40),
    appVersionRef: 'synthetic-release',
    devPreviewRef: null,
    transform: object('transform'),
    validation: object('validation'),
  };
  const strip = ({ wasmSha256: _wasmSha256, ...rest }: FunctionArtifactIdentity) => rest;
  const readiness = createServerActivationReadiness(
    {
      expectedBuild: {
        async read(supplied) {
          assert.deepEqual(supplied, scope);
          return build;
        },
      },
      async observeFunctions(supplied) {
        assert.deepEqual(supplied, scope);
        return {
          transform: 'present',
          validation: 'present',
          observation: {
            ...scope,
            observedAt: now().toISOString(),
            transform: strip(build.transform),
            validation: strip(build.validation),
          },
        };
      },
      currentDay: () => 20727,
    },
    {
      async read(supplied) {
        assert.deepEqual(supplied, scope);
        return {
          version: 'm5-trusted-release-v1',
          recordId: 'synthetic-release-1',
          activeAppVersionRef: build.appVersionRef,
          attestation: {
            ...build,
            evidenceKind: 'RELEASE_BOUND',
            observedAt: now().toISOString(),
            expiresAt: '2026-10-02T00:00:00Z',
          },
        };
      },
    },
  );
  return core.productionActivations.create({
    appId,
    appClientId,
    remote,
    readiness,
    now,
    maxObservationAgeMs: 1000,
  });
}
