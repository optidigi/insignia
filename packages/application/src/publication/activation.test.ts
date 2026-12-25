import { describe, expect, it } from 'vitest';
import type { ExpectedFunctionBuild, FunctionArtifactScope } from '../keys/artifact-attestation.js';
import { publicKeyFromSeed } from '../keys/crypto.js';
import { buildPublicConfig } from '../keys/public-config.js';
import {
  type ActivationCandidate,
  type ActivationEvidence,
  ActivationFenceError,
  activationDigest,
  createPublicationActivation,
} from './activation.js';

const now = new Date('2026-10-01T12:00:00.000Z');
const dayOf = (at: Date) => Math.floor(at.getTime() / 86_400_000);

function fixture() {
  let clock = now;
  // Runs before the clock read with this number, counted from when it was set.
  let onClockRead: { read: number; run: () => void } | undefined;
  const readClock = () => {
    if (onClockRead && --onClockRead.read === 0) onClockRead.run();
    return new Date(clock);
  };
  const scope = {
    shopId: 'synthetic-shop',
    installationGeneration: '1',
    authorizationGeneration: '11111111-1111-4111-8111-111111111111',
    authorizationEpoch: 0,
  };
  const projection = { synthetic: true };
  const publicConfig = (lastDay: number) =>
    buildPublicConfig({
      scope,
      keys: [
        { id: 7, publicKey: publicKeyFromSeed(new Uint8Array(32).fill(42)), state: 'active', firstDay: 20000, lastDay },
      ],
    });
  let candidate: ActivationCandidate = {
    shopId: scope.shopId,
    configId: 'config',
    operationId: 'operation',
    revisionId: 'revision',
    revisionHash: 'a'.repeat(64),
    operationSequence: '1',
    scope,
    appClientId: 'a'.repeat(32),
    shopifyShopId: 'gid://shopify/Shop/1',
    productId: 'gid://shopify/Product/42',
    mode: 'required',
    phase: 'activation-pending',
    status: 'observed',
    desiredProjection: projection,
    desiredProjectionDigest: activationDigest(projection),
    observedProjectionDigest: activationDigest(projection),
    publicConfig: publicConfig(30000),
    selectedKeyId: 7,
  };
  const evidence: ActivationEvidence[] = [];
  const artifactScope = { shopId: scope.shopId, installationGeneration: '1', appClientId: candidate.appClientId };
  const object = { apiVersion: '2026-07', inputQuerySha256: 'a'.repeat(64) };
  const transform = { ...object, functionId: 't', handle: 't', apiType: 'cart_transform' as const };
  const validation = { ...object, functionId: 'v', handle: 'v', apiType: 'cart_checkout_validation' as const };
  const build: ExpectedFunctionBuild = {
    ...artifactScope,
    schemaVersion: 1,
    sourceCommit: 'c'.repeat(40),
    appVersionRef: 'synthetic-release',
    devPreviewRef: null,
    transform: { ...transform, wasmSha256: 'b'.repeat(64) },
    validation: { ...validation, wasmSha256: 'b'.repeat(64) },
  };
  const state = {
    attestation: undefined as unknown,
    observation: {} as Partial<FunctionArtifactScope & { observedAt: string }>,
    validation: 'present' as 'present' | 'missing',
    projection: projection as unknown,
    projectionFails: false,
    storeFails: undefined as Error | undefined,
    authorized: true,
    /** What a synchronous calendar computation costs. */
    calendar: () => {},
  };
  const released = () => ({
    ...build,
    evidenceKind: 'RELEASE_BOUND',
    observedAt: clock.toISOString(),
    expiresAt: '2026-10-03T12:00:00.000Z',
  });
  const activation = createPublicationActivation({
    now: readClock,
    maxObservationAgeMs: 1000,
    store: {
      locked: async (_identity, action) => {
        if (state.storeFails) throw state.storeFails;
        return action({
          candidate,
          commit: async (value) => {
            evidence.push(value);
          },
        });
      },
    },
    readiness: {
      beforeWrite: () => state.authorized,
      expectedBuild: { read: async () => build },
      trustedEvidence: { read: async () => (state.attestation === undefined ? released() : state.attestation) },
      observeFunctions: async () => ({
        transform: 'present',
        validation: state.validation,
        observation: {
          ...artifactScope,
          observedAt: clock.toISOString(),
          transform,
          validation,
          ...state.observation,
        },
      }),
      observeProjection: async () => {
        if (state.projectionFails) throw new Error('throttled');
        return { projection: state.projection, observedAt: clock.toISOString() };
      },
      currentDay: (_candidate, at) => {
        state.calendar();
        return dayOf(at);
      },
    },
  });
  return {
    state,
    build,
    evidence,
    advance: async () =>
      (await activation.advance({ shopId: scope.shopId, configId: 'config', operationId: 'operation' })).kind,
    set candidate(value: Partial<ActivationCandidate>) {
      candidate = { ...candidate, ...value };
    },
    keyUntil: (lastDay: number) => {
      candidate = { ...candidate, publicConfig: publicConfig(lastDay) };
    },
    onClockRead: (read: number, run: () => void) => {
      onClockRead = { read, run };
    },
    tick: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    set clock(value: Date) {
      clock = value;
    },
  };
}

describe('publication activation', () => {
  it('commits the exact observed publication once every premise holds', async () => {
    const f = fixture();
    expect(await f.advance()).toBe('ACTIVE');
    expect(f.evidence).toEqual([
      expect.objectContaining({
        version: 'm5-activation-evidence-v3',
        decisionVersion: 3,
        revisionId: 'revision',
        operationSequence: '1',
        selectedKeyId: 7,
        observedProjectionDigest: activationDigest({ synthetic: true }),
        artifactEvidenceRef: 'synthetic-release',
        createdAt: now.toISOString(),
      }),
    ]);
  });
  it('answers for a publication that is live, or has fields to write, without a decision', async () => {
    const f = fixture();
    f.candidate = { phase: 'policy-written', status: 'requested' };
    expect(await f.advance()).toBe('PENDING');
    f.candidate = { phase: 'active', status: 'activated' };
    expect(await f.advance()).toBe('ACTIVE');
    expect(f.evidence).toEqual([]);
  });
  it.each([
    ['no release record', { attestation: null }],
    ['a record that names only the source', { attestation: { evidenceKind: 'SOURCE_ONLY' } }],
    ['a record of a development preview', { attestation: { evidenceKind: 'DEV_PREVIEW_OBSERVED' } }],
    ['a stale look at the Functions', { observation: { observedAt: '2026-10-01T11:00:00.000Z' } }],
    ['a Function without an enabled deployment', { validation: 'missing' as const }],
    ['no release record and no answer from Shopify', { attestation: null, projectionFails: true }],
  ])('waits for the release with %s', async (_name, change) => {
    const f = fixture();
    Object.assign(f.state, change);
    expect(await f.advance()).toBe('WAITING_RELEASE');
    expect(f.evidence).toEqual([]);
  });
  it.each([
    ['sourceCommit', 'f'.repeat(40)],
    ['appVersionRef', 'another-release'],
  ])('waits for the release when the record has another %s', async (field, value) => {
    const f = fixture();
    f.state.attestation = {
      ...f.build,
      evidenceKind: 'RELEASE_BOUND',
      observedAt: now.toISOString(),
      expiresAt: '2026-10-02T12:00:00.000Z',
      [field]: value,
    };
    expect(await f.advance()).toBe('WAITING_RELEASE');
    expect(f.evidence).toEqual([]);
  });
  it.each([
    ['the fields read back differently', { projection: { synthetic: 'changed' } }],
    ['the read fails', { projectionFails: true }],
    ['the publication changed under its lock', { storeFails: new ActivationFenceError('superseded') }],
  ])('leaves the next step to find out why when %s', async (_name, change) => {
    const f = fixture();
    Object.assign(f.state, change);
    expect(await f.advance()).toBe('PENDING');
    expect(f.evidence).toEqual([]);
  });
  it('passes any other failure on, and commits nothing for a request that lost its authority', async () => {
    const f = fixture();
    f.state.storeFails = new Error('connection lost');
    await expect(f.advance()).rejects.toThrow('connection lost');
    f.state.storeFails = undefined;
    f.state.authorized = false;
    await expect(f.advance()).rejects.toThrow('Activation authority expired');
    expect(f.evidence).toEqual([]);
  });
  it('refuses a key that does not cover the whole time an offer is valid', async () => {
    const f = fixture();
    f.keyUntil(dayOf(now) + 1);
    await expect(f.advance()).rejects.toThrow('Signing key is not issuance ready');
    f.keyUntil(dayOf(now) + 2);
    expect(await f.advance()).toBe('ACTIVE');
  });
});

describe('the decision clock', () => {
  it('settles when every calendar computation crosses a clock tick', async () => {
    const f = fixture();
    f.state.calendar = () => f.tick(1);
    expect(await f.advance()).toBe('ACTIVE');
  });
  it('refuses a calendar computation that outlasts the observations', async () => {
    const f = fixture();
    f.state.calendar = () => f.tick(2000);
    await expect(f.advance()).rejects.toThrow('Activation calendar calculation exceeded decision budget');
    expect(f.evidence).toEqual([]);
  });
  it('refuses a decision whose window reaches merchant midnight', async () => {
    const f = fixture();
    f.clock = new Date('2026-10-01T23:59:59.999Z');
    await expect(f.advance()).rejects.toThrow('Merchant day changed during activation decision');
    expect(f.evidence).toEqual([]);
  });
  it('a midnight at any clock read never commits with a key that is a day short', async () => {
    let committed = 0;
    for (let read = 1; read <= 6; read++) {
      const f = fixture();
      f.clock = new Date('2026-10-01T23:59:59.999Z');
      f.keyUntil(dayOf(now) + 2);
      f.onClockRead(read, () => f.tick(1));
      await f.advance().catch((error: unknown) => expect(error).toBeInstanceOf(Error));
      for (const value of f.evidence) {
        committed++;
        expect(dayOf(new Date(value.createdAt)) + 2).toBeLessThanOrEqual(dayOf(now) + 2);
      }
    }
    expect(committed).toBe(0);
  });
});

it('evidence array accessors and hidden extras are rejected without invoking code', () => {
  let invoked = false;
  const value = [1];
  Object.defineProperty(value, '0', {
    enumerable: true,
    get: () => {
      invoked = true;
      return 1;
    },
  });
  expect(() => activationDigest(value)).toThrow();
  expect(invoked).toBe(false);
  const extra = [1];
  Object.defineProperty(extra, 'hidden', { value: 'ignored' });
  expect(() => activationDigest(extra)).toThrow();
  expect(activationDigest([1, { b: true, a: null }])).toBe(activationDigest([1, { a: null, b: true }]));
});
