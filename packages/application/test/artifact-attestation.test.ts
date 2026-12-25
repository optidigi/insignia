import { describe, expect, test } from 'vitest';
import {
  assertProductionFunctionArtifactReady,
  parseFunctionArtifactAttestation,
} from '../src/keys/artifact-attestation.js';

const scope = {
  shopId: 'shop-a',
  installationGeneration: '7',
  authorizationGeneration: '11111111-1111-4111-8111-111111111111',
  authorizationEpoch: 0,
};
const build = () => ({
  schemaVersion: 1 as const,
  shopId: scope.shopId,
  installationGeneration: scope.installationGeneration,
  appClientId: 'client-a',
  sourceCommit: '28e69864ebb9796504861a541363880cc86a82f8',
  appVersionRef: null,
  devPreviewRef: 'preview-a',
  transform: {
    functionId: 'function-transform',
    handle: 'insignia-experimental-v2-transform',
    apiType: 'cart_transform' as const,
    apiVersion: '2026-07',
    inputQuerySha256: '1'.repeat(64),
    wasmSha256: '2'.repeat(64),
  },
  validation: {
    functionId: 'function-validation',
    handle: 'insignia-experimental-v2-validation',
    apiType: 'cart_checkout_validation' as const,
    apiVersion: '2026-07',
    inputQuerySha256: '3'.repeat(64),
    wasmSha256: '4'.repeat(64),
  },
});
const diagnostic = () => {
  const expectedBuild = build();
  const { wasmSha256: _transformWasm, ...transform } = expectedBuild.transform;
  const { wasmSha256: _validationWasm, ...validation } = expectedBuild.validation;
  return {
    scope: { shopId: scope.shopId, installationGeneration: scope.installationGeneration, appClientId: 'client-a' },
    expectedBuild,
    attestation: {
      ...structuredClone(expectedBuild),
      evidenceKind: 'DEV_PREVIEW_OBSERVED' as const,
      observedAt: '2026-09-30T10:00:00Z',
      expiresAt: '2026-09-30T10:05:00Z',
    },
    observation: {
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      appClientId: 'client-a',
      observedAt: '2026-09-30T10:00:00Z',
      transform,
      validation,
    },
    now: new Date('2026-09-30T10:00:01Z'),
    maxObservationAgeMs: 30_000,
  };
};
const release = () => {
  const value = diagnostic();
  const expectedBuild = { ...value.expectedBuild, appVersionRef: 'version-a', devPreviewRef: null };
  return {
    ...value,
    expectedBuild,
    attestation: {
      ...value.attestation,
      ...structuredClone(expectedBuild),
      evidenceKind: 'RELEASE_BOUND' as const,
    },
  };
};
const targetRelease = () => {
  const legacy = release();
  const targetModules = {
    transform: { moduleId: 'module-transform', target: 'cart.transform.run', export: 'cart_transform_run' },
    validation: {
      moduleId: 'module-validation',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  };
  const expectedBuild = { ...legacy.expectedBuild, schemaVersion: 2 as const, targetModules };
  return {
    ...legacy,
    expectedBuild,
    attestation: { ...legacy.attestation, ...structuredClone(expectedBuild), targetObservedAt: '2026-09-30T10:00:00Z' },
    observation: {
      ...legacy.observation,
      schemaVersion: 2 as const,
      transform: { ...legacy.observation.transform, inputQuerySha256: null },
      validation: { ...legacy.observation.validation, inputQuerySha256: null },
    },
  };
};

describe('Function artifact readiness authority', () => {
  test('fresh independent Active target configuration qualifies an explicit v2 nullable legacy observation', () => {
    expect(() => assertProductionFunctionArtifactReady(targetRelease())).not.toThrow();
    const legacy = release();
    expect(() =>
      assertProductionFunctionArtifactReady({ ...legacy, observation: targetRelease().observation }),
    ).toThrow('Function artifact');
  });

  test('v2 target authority rejects missing, stale, contradictory and mixed-version evidence', () => {
    for (const change of [
      (v: ReturnType<typeof targetRelease>) => {
        v.attestation.targetModules.transform.moduleId = 'other-module';
      },
      (v: ReturnType<typeof targetRelease>) => {
        v.attestation.transform.inputQuerySha256 = 'f'.repeat(64);
      },
      (v: ReturnType<typeof targetRelease>) => {
        v.attestation.targetObservedAt = '2026-09-30T09:59:30Z';
      },
      (v: ReturnType<typeof targetRelease>) => {
        v.attestation.targetObservedAt = '2026-09-30T10:00:02Z';
      },
      (v: ReturnType<typeof targetRelease>) => {
        v.observation.transform.functionId = 'other-function';
      },
      (v: ReturnType<typeof targetRelease>) => {
        Object.assign(v.observation.validation, { inputQuerySha256: 'f'.repeat(64) });
      },
      (v: ReturnType<typeof targetRelease>) => {
        Object.assign(v.attestation, { schemaVersion: 1 });
      },
      (v: ReturnType<typeof targetRelease>) => {
        Reflect.deleteProperty(v.attestation, 'targetObservedAt');
      },
      (v: ReturnType<typeof targetRelease>) => {
        Object.assign(v.attestation, {
          evidenceKind: 'DEV_PREVIEW_OBSERVED',
          appVersionRef: null,
          devPreviewRef: 'preview-a',
        });
      },
    ]) {
      const value = targetRelease();
      change(value);
      expect(() => assertProductionFunctionArtifactReady(value)).toThrow('Function artifact');
    }
  });
  test('matching dev-preview evidence does not permit production', () => {
    expect(() => assertProductionFunctionArtifactReady(diagnostic())).toThrow('RELEASE_BOUND');
  });
  test('source-only evidence does not permit production', () => {
    const value = diagnostic();
    const attestation = { ...value.attestation, evidenceKind: 'SOURCE_ONLY', appVersionRef: null, devPreviewRef: null };
    expect(() => assertProductionFunctionArtifactReady({ ...value, attestation })).toThrow('RELEASE_BOUND');
  });
  test('attestation parsing creates a deeply frozen independent snapshot', () => {
    const source = release().attestation;
    const parsed = parseFunctionArtifactAttestation(source);
    source.transform.functionId = 'changed-after-validation';
    expect(parsed.transform.functionId).toBe('function-transform');
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.transform)).toBe(true);
    expect(Object.isFrozen(parsed.validation)).toBe(true);
    expect(() => Object.assign(parsed.validation, { wasmSha256: 'f'.repeat(64) })).toThrow();
  });
  test.each([
    null,
    {},
    [],
    { ...release().attestation, schemaVersion: 2 },
    { ...release().attestation, secret: 'forbidden-extra-field' },
    { ...release().attestation, sourceCommit: 'short-commit' },
    { ...release().attestation, installationGeneration: '07' },
    { ...release().attestation, devPreviewRef: 'preview-a' },
    { ...release().attestation, appVersionRef: null },
    { ...release().attestation, evidenceKind: 'BEHAVIORALLY_VERIFIED' },
    { ...release().attestation, observedAt: '2026-02-30T10:00:00Z' },
    { ...release().attestation, expiresAt: '2026-09-30T10:00:00Z' },
    { ...release().attestation, transform: { ...build().transform, wasmSha256: 'A'.repeat(64) } },
    { ...release().attestation, validation: { ...build().validation, inputQuerySha256: 123 } },
  ])('rejects malformed/version-confused attestation %#', (attestation) => {
    expect(() => parseFunctionArtifactAttestation(attestation)).toThrow('Function artifact');
  });
  test('missing evidence/build/observation and invalid freshness settings fail closed', () => {
    const value = release();
    for (const field of ['attestation', 'expectedBuild', 'observation'] as const) {
      expect(() => assertProductionFunctionArtifactReady({ ...value, [field]: null })).toThrow('Function artifact');
    }
    expect(() => assertProductionFunctionArtifactReady({ ...value, now: new Date('invalid') })).toThrow(
      'Function artifact',
    );
    for (const maxObservationAgeMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertProductionFunctionArtifactReady({ ...value, maxObservationAgeMs })).toThrow(
        'Function artifact',
      );
    }
    expect(() =>
      assertProductionFunctionArtifactReady({ ...value, observation: { ...value.observation, transform: null } }),
    ).toThrow('Function artifact');
    expect(() =>
      assertProductionFunctionArtifactReady({
        ...value,
        observation: {
          ...value.observation,
          validation: { ...value.observation.validation, wasmSha256: '4'.repeat(64) },
        },
      }),
    ).toThrow('Function artifact');
  });
  test.each([
    [
      'source commit',
      (value: ReturnType<typeof release>) => {
        value.attestation.sourceCommit = 'f'.repeat(40);
      },
    ],
    [
      'transform Wasm',
      (value: ReturnType<typeof release>) => {
        value.attestation.transform.wasmSha256 = 'f'.repeat(64);
      },
    ],
    [
      'validation query',
      (value: ReturnType<typeof release>) => {
        value.attestation.validation.inputQuerySha256 = 'f'.repeat(64);
      },
    ],
    [
      'Function ID',
      (value: ReturnType<typeof release>) => {
        value.attestation.transform.functionId = 'other-function';
      },
    ],
    [
      'handle',
      (value: ReturnType<typeof release>) => {
        value.attestation.validation.handle = 'other-handle';
      },
    ],
    [
      'app client',
      (value: ReturnType<typeof release>) => {
        value.attestation.appClientId = 'other-app';
      },
    ],
    [
      'API version',
      (value: ReturnType<typeof release>) => {
        value.attestation.transform.apiVersion = '2026-04';
      },
    ],
    [
      'API type',
      (value: ReturnType<typeof release>) => {
        Object.assign(value.attestation.validation, { apiType: 'cart_transform' });
      },
    ],
    [
      'app version',
      (value: ReturnType<typeof release>) => {
        value.attestation.appVersionRef = 'other-version';
      },
    ],
    [
      'preview version',
      (value: ReturnType<typeof release>) => {
        Object.assign(value.attestation, { devPreviewRef: 'other-preview' });
      },
    ],
    [
      'tenant',
      (value: ReturnType<typeof release>) => {
        value.attestation.shopId = 'shop-b';
      },
    ],
    [
      'prior install',
      (value: ReturnType<typeof release>) => {
        value.attestation.installationGeneration = '6';
      },
    ],
    [
      'stale evidence',
      (value: ReturnType<typeof release>) => {
        value.attestation.observedAt = '2026-09-30T09:00:00Z';
      },
    ],
    [
      'expired evidence',
      (value: ReturnType<typeof release>) => {
        value.attestation.expiresAt = '2026-09-30T10:00:01Z';
      },
    ],
    [
      'future evidence',
      (value: ReturnType<typeof release>) => {
        value.attestation.observedAt = '2026-09-30T10:00:02Z';
      },
    ],
    [
      'current Function ID',
      (value: ReturnType<typeof release>) => {
        value.observation.transform.functionId = 'other-function';
      },
    ],
    [
      'current query',
      (value: ReturnType<typeof release>) => {
        value.observation.validation.inputQuerySha256 = 'f'.repeat(64);
      },
    ],
    [
      'current app',
      (value: ReturnType<typeof release>) => {
        value.observation.appClientId = 'other-app';
      },
    ],
    [
      'current install',
      (value: ReturnType<typeof release>) => {
        value.observation.installationGeneration = '6';
      },
    ],
    [
      'stale observation',
      (value: ReturnType<typeof release>) => {
        value.observation.observedAt = '2026-09-30T09:00:00Z';
      },
    ],
    [
      'independent source',
      (value: ReturnType<typeof release>) => {
        value.expectedBuild.sourceCommit = 'f'.repeat(40);
      },
    ],
    [
      'independent Wasm',
      (value: ReturnType<typeof release>) => {
        value.expectedBuild.validation.wasmSha256 = 'f'.repeat(64);
      },
    ],
  ])('rejects mismatched %s', (_name, change) => {
    const value = release();
    change(value);
    expect(() => assertProductionFunctionArtifactReady(value)).toThrow('Function artifact');
  });
});
