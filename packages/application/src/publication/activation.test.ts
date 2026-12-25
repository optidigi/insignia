import { describe, expect, it } from 'vitest';
import { publicKeyFromSeed } from '../keys/crypto.js';
import { buildPublicConfig } from '../keys/public-config.js';
import type { StoreRelease } from '../keys/store-release.js';
import {
  type ActivationCandidate,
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
    externalInstallationId: 'gid://shopify/AppInstallation/9',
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
  const commits: Date[] = [];
  const state = {
    release: {} as Partial<StoreRelease> | null,
    projection: projection as unknown,
    projectionFails: false,
    storeFails: undefined as Error | undefined,
    authorized: true,
    /** What a synchronous calendar computation costs. */
    calendar: () => {},
  };
  const release = (): StoreRelease => ({
    shopId: scope.shopId,
    installationGeneration: '1',
    observedAt: clock.toISOString(),
    transform: 'present',
    validation: 'present',
    installation: { id: 'gid://shopify/AppInstallation/9', missingScopes: [] },
  });
  const activation = createPublicationActivation({
    now: readClock,
    maxObservationAgeMs: 1000,
    store: {
      locked: async (_identity, action) => {
        if (state.storeFails) throw state.storeFails;
        return action({
          candidate,
          commit: async () => {
            commits.push(new Date(clock));
          },
        });
      },
    },
    readiness: {
      beforeWrite: () => state.authorized,
      storeRelease: () => state.release && { ...release(), ...state.release },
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
    commits,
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
    expect(f.commits).toEqual([now]);
  });
  it('answers for a publication that is live, or has fields to write, without a decision', async () => {
    const f = fixture();
    f.candidate = { phase: 'policy-written', status: 'requested' };
    expect(await f.advance()).toBe('PENDING');
    f.candidate = { phase: 'active', status: 'activated' };
    expect(await f.advance()).toBe('ACTIVE');
    expect(f.commits).toEqual([]);
  });
  it.each([
    ['a Function without an enabled deployment', { validation: 'missing' }, 'functions'],
    ['a Function of another build', { transform: 'unknown' }, 'functions'],
    ['a disabled Function', { validation: 'drift' }, 'functions'],
    ['a Function that does not block', { transform: 'non_blocking' }, 'functions_not_blocking'],
    [
      'a missing scope',
      { installation: { id: 'gid://shopify/AppInstallation/9', missingScopes: ['write_products'] } },
      'scopes',
    ],
    ['another app', { installation: null }, 'installation'],
    [
      'another installation',
      { installation: { id: 'gid://shopify/AppInstallation/8', missingScopes: [] } },
      'installation',
    ],
    ['another generation', { installationGeneration: '2' }, 'installation'],
  ] as const)('refuses to go live in a store with %s', async (_name, release, reason) => {
    const f = fixture();
    f.state.release = release;
    await expect(f.advance()).rejects.toMatchObject({ name: 'StoreReleaseError', reason });
    expect(f.commits).toEqual([]);
  });
  it.each([
    ['the fields read back differently', { projection: { synthetic: 'changed' } }],
    ['the read fails', { projectionFails: true }],
    ['the look at the store is stale', { release: { observedAt: '2026-10-01T11:59:58.000Z' } }],
    ['nobody looked at the store', { release: null }],
    ['the publication changed under its lock', { storeFails: new ActivationFenceError('superseded') }],
  ])('leaves the next step to find out why when %s', async (_name, change) => {
    const f = fixture();
    Object.assign(f.state, change);
    expect(await f.advance()).toBe('PENDING');
    expect(f.commits).toEqual([]);
  });
  it('passes any other failure on, and commits nothing for a request that lost its authority', async () => {
    const f = fixture();
    f.state.storeFails = new Error('connection lost');
    await expect(f.advance()).rejects.toThrow('connection lost');
    f.state.storeFails = undefined;
    f.state.authorized = false;
    await expect(f.advance()).rejects.toThrow('Activation authority expired');
    expect(f.commits).toEqual([]);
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
    expect(f.commits).toEqual([]);
  });
  it('refuses a decision whose window reaches merchant midnight', async () => {
    const f = fixture();
    f.clock = new Date('2026-10-01T23:59:59.999Z');
    await expect(f.advance()).rejects.toThrow('Merchant day changed during activation decision');
    expect(f.commits).toEqual([]);
  });
  it('a midnight at any clock read never commits with a key that is a day short', async () => {
    let committed = 0;
    for (let read = 1; read <= 6; read++) {
      const f = fixture();
      f.clock = new Date('2026-10-01T23:59:59.999Z');
      f.keyUntil(dayOf(now) + 2);
      f.onClockRead(read, () => f.tick(1));
      await f.advance().catch((error: unknown) => expect(error).toBeInstanceOf(Error));
      for (const value of f.commits) {
        committed++;
        expect(dayOf(value) + 2).toBeLessThanOrEqual(dayOf(now) + 2);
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
