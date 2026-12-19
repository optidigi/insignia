import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestFn } from 'node:test';
import test from 'node:test';
import {
  createReleaseVerificationClient,
  parseReleaseVerificationRequest,
} from '../../apps/web/src/server/admin/release-verification.ts';
import staging11Binding from '../../deployment/m5-runtime/insignia-staging-11-f6b20fe9-release-binding.json' with {
  type: 'json',
};
import staging12Binding from '../../deployment/m5-runtime/insignia-staging-12-4b9fb6c7-release-binding.json' with {
  type: 'json',
};
import historicalModules from '../../deployment/m5-runtime/native-function-module-baseline.json' with { type: 'json' };
import productionStaging5Binding from '../../deployment/m5-runtime/prod-staging5-33e9328b-20261211-release-binding.json' with {
  type: 'json',
};
import productionStaging6Binding from '../../deployment/m5-runtime/prod-staging6-3280e251-20261213-release-binding.json' with {
  type: 'json',
};
import productionStaging7Binding from '../../deployment/m5-runtime/prod-staging7-b9374691-20261213-release-binding.json' with {
  type: 'json',
};
import productionStaging8Binding from '../../deployment/m5-runtime/prod-staging8-959c9972-20261214-release-binding.json' with {
  type: 'json',
};
import productionStaging9Binding from '../../deployment/m5-runtime/prod-staging9-3b5f199e-20261214-release-binding.json' with {
  type: 'json',
};
import productionStaging10Binding from '../../deployment/m5-runtime/prod-staging10-bc27d511-20261215-release-binding.json' with {
  type: 'json',
};
import productionStaging11Binding from '../../deployment/m5-runtime/prod-staging11-f6b20fe9-20261216-release-binding.json' with {
  type: 'json',
};
import productionStaging12Binding from '../../deployment/m5-runtime/prod-staging12-4b9fb6c7-20261219-release-binding.json' with {
  type: 'json',
};
import { ACCEPTED_SHOPIFY_API_VERSIONS } from '../../packages/application/src/shopify/api-version.ts';
import {
  SHOPIFY_APPS as RUNTIME_SHOPIFY_APPS,
  resolveRuntimeReleaseProfile,
} from '../../packages/shopify/src/runtime-release-profile.ts';
import type { ReleaseAppendInput } from './append.mts';
import { qualifyReleaseAppendInput } from './append.mts';
import { collectFreshTrustedRelease } from './collector.mts';
import { fixture } from './collector-fixture.mts';
import {
  assertProfileAppIdentity,
  CURRENT_FUNCTION_BUILD,
  FUNCTION_API_VERSIONS,
  FUNCTION_BUILDS,
  functionApiVersion,
  releaseProfile,
  releaseProfileNames,
  SHOPIFY_APPS,
} from './profiles.mts';
import { createReleaseVerificationServer } from './server.mts';
import { object, required, text } from './validation.mts';

test('every Function build before the 2026-10 builds names 2026-07; a build must name an accepted version', () => {
  const builds202610 = ['apiVersion202610Functions', 'productionStaging8Functions'];
  for (const [name, build] of Object.entries(FUNCTION_BUILDS))
    assert.equal(functionApiVersion(build), builds202610.includes(name) ? '2026-10' : '2026-07', name);
  assert.equal(functionApiVersion({ ...FUNCTION_BUILDS.rustRefreshFunctions, apiVersion: '2026-10' }), '2026-10');
  assert.throws(() => functionApiVersion({ ...FUNCTION_BUILDS.rustRefreshFunctions, apiVersion: '2027-01' }));
  const { apiVersion: _, ...unnamed } = FUNCTION_BUILDS.rustRefreshFunctions;
  assert.throws(() => functionApiVersion(unnamed as typeof FUNCTION_BUILDS.rustRefreshFunctions));
  assert.deepEqual([...FUNCTION_API_VERSIONS], [...ACCEPTED_SHOPIFY_API_VERSIONS]);
});
test('the current Function build names the api_version its extensions and schemas are built at', () => {
  const version = functionApiVersion(CURRENT_FUNCTION_BUILD);
  const root = new URL('../../', import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
  for (const kind of ['transform', 'validation']) {
    assert.match(
      read(`extensions/insignia-cart-${kind}/shopify.extension.toml`),
      new RegExp(`^api_version = "${version}"$`, 'm'),
      kind,
    );
    assert.match(
      read(`extensions/insignia-cart-${kind}/schema.graphql`),
      new RegExp(`^# api_version: ${version}$`, 'm'),
      kind,
    );
    assert.match(read(`crates/cart-${kind}/schema.graphql`), new RegExp(`^# api_version: ${version}$`, 'm'), kind);
  }
});
test('a profile holds only what the per-shop verifier compares a store against', () => {
  for (const name of releaseProfileNames()) {
    const profile = releaseProfile(name);
    // No app-wide version inventory, version tag or module baseline: those were App Management reads.
    assert.deepEqual(Object.keys(profile).sort(), ['app', 'functions', 'grants', 'versionId'], name);
    assert.match(profile.versionId, /^[1-9][0-9]*$/, name);
    assert.ok(Object.values(FUNCTION_BUILDS).includes(profile.functions), name);
  }
});

test('each Function build carries the target modules its Function modules were released with', () => {
  // The original build's committed module baseline is the historical source of these values.
  for (const kind of ['transform', 'validation'] as const) {
    const module = required(historicalModules.find((m) => m.handle === `insignia-experimental-v2-${kind}`));
    const target = required(required(module.config.targets)[0]);
    assert.deepEqual(FUNCTION_BUILDS.originalFunctions.targetModules[kind], {
      moduleId: module.config.module_id,
      target: target.handle,
      export: target.export,
    });
  }
  for (const build of Object.values(FUNCTION_BUILDS)) {
    const { transform, validation } = build.targetModules;
    assert.notEqual(transform.moduleId, validation.moduleId);
    assert.deepEqual([transform.target, transform.export], ['cart.transform.run', 'cart_transform_run']);
    assert.deepEqual(
      [validation.target, validation.export],
      ['cart.validations.generate.run', 'cart_validations_generate_run'],
    );
  }
});

test('the dependency refresh selects the exact new Function build and retains the cart-line v3 queries', () => {
  const runtime = resolveRuntimeReleaseProfile('native-dependency-refresh-4991bcf9');
  const release = releaseProfile(runtime.name);
  const previous = releaseProfile('native-designer-intent-8e69c5ef');
  assert.equal(runtime.activeVersionRef, '1267604848641');
  assert.equal(release.versionId, runtime.activeVersionRef);
  assert.equal(release.functions.sourceCommit, runtime.functionsSourceCommit);
  assert.equal(release.functions.sourceCommit, '4991bcf9043764aabf28b0c040d5b71609c7a8c0');
  for (const kind of ['transform', 'validation'] as const) {
    assert.equal(release.functions[kind].inputQuerySha256, previous.functions[kind].inputQuerySha256);
    assert.notEqual(release.functions[kind].wasmSha256, previous.functions[kind].wasmSha256);
  }
  assert.equal(
    release.functions.transform.wasmSha256,
    '98f240a894be1860c8491f01c1004d673ebf7ddda52c86ecb8ca716834680b1a',
  );
  assert.equal(
    release.functions.validation.wasmSha256,
    '9eaf1dcb9004f484ae791ba99d0edbff27d9fe4991ee919fcffd7c716d9c7732',
  );
});

test('the current Function source is the apiVersion202610Functions build: 2026-10 Wasm for the released input queries', () => {
  const query = (path: string) =>
    createHash('sha256')
      .update(readFileSync(new URL(`../../${path}`, import.meta.url)))
      .digest('hex');
  assert.equal(CURRENT_FUNCTION_BUILD, FUNCTION_BUILDS.apiVersion202610Functions);
  assert.equal(functionApiVersion(CURRENT_FUNCTION_BUILD), '2026-10');
  // #975's merge commit; the modules are insignia-staging-8-959c9972's, read back from App Management on 14 December.
  assert.equal(CURRENT_FUNCTION_BUILD.sourceCommit, '959c997295e4a395192d77610bc30f29377b94ef');
  assert.deepEqual(
    [CURRENT_FUNCTION_BUILD.targetModules.transform.moduleId, CURRENT_FUNCTION_BUILD.targetModules.validation.moduleId],
    ['7c638c18-43a5-4a72-9003-711d87051540', '43d2101a-8a26-452e-a061-b7c9bd5b11c9'],
  );
  assert.equal(
    CURRENT_FUNCTION_BUILD.transform.wasmSha256,
    '81b9730819d42db36de2befc5af143a037d96fef29f2f529976879dc9bd19aad',
  );
  assert.equal(
    CURRENT_FUNCTION_BUILD.validation.wasmSha256,
    '909fb140331f9f83977a5237e490dce99d2f636298d86d0f6ee43a615cfffe4c',
  );
  assert.equal(
    CURRENT_FUNCTION_BUILD.transform.inputQuerySha256,
    query('extensions/insignia-cart-transform/src/cart_transform_run.graphql'),
  );
  assert.equal(
    CURRENT_FUNCTION_BUILD.validation.inputQuerySha256,
    query('extensions/insignia-cart-validation/src/cart_validations_generate_run.graphql'),
  );
  // The 2026-10 schemas and serde 1.0.230 / serde_json 1.0.157 move only the bytes; the queries are the released ones.
  for (const kind of ['transform', 'validation'] as const) {
    assert.equal(
      CURRENT_FUNCTION_BUILD[kind].inputQuerySha256,
      FUNCTION_BUILDS.rustRefreshFunctions[kind].inputQuerySha256,
    );
    // New bytes are a new build: no earlier build may share its Wasm or its Function modules. Production runs the
    // same bytes under its own Function modules (productionStaging8Functions), as productionStaging5Functions does.
    const production = FUNCTION_BUILDS.productionStaging8Functions;
    assert.equal(production[kind], CURRENT_FUNCTION_BUILD[kind]);
    assert.notEqual(production.targetModules[kind].moduleId, CURRENT_FUNCTION_BUILD.targetModules[kind].moduleId);
    for (const build of Object.values(FUNCTION_BUILDS)) {
      if (build === CURRENT_FUNCTION_BUILD || build === production) continue;
      assert.notEqual(CURRENT_FUNCTION_BUILD[kind].wasmSha256, build[kind].wasmSha256);
      assert.notEqual(CURRENT_FUNCTION_BUILD.targetModules[kind].moduleId, build.targetModules[kind].moduleId);
      assert.notEqual(production.targetModules[kind].moduleId, build.targetModules[kind].moduleId);
    }
  }
});

const runtimeProfileNames = [
  'native-cart-line-v3-aa3b6166',
  'native-functions-renew-8fffc9de',
  'native-cart-repair-eb386d22',
  'native-canonical-313b12ad',
  'native-review-nav-8a7ee446',
  'native-loading-defd05b0',
  'native-review-cart-1f4595f',
  'native-startup-771bb8f',
  'native-recovery-e2c3dc5',
  'native-speed-e52be93',
  'native-performance-b2729a6',
  'native-parity-466a687',
  'native-behavior-6b6c15e',
  'native-selected-fixed-81830c6',
  'native-cart-fd9cc61',
  'native-fixed-5c04fa8',
  'native-theme-ced0143',
  'selected-ui-aab4a4b',
  'selected-ui-f48efa2',
  'm5-functions-9c2e56b42fbf',
  'm8-read-orders-617057f',
  'm8-app-proxy-3d2a02e',
  'm8-theme-c8d8713',
  'm8-cookie-91b35ab',
  'm8-preview-28443bd',
  'lean-markets-7b17cd9',
  'lean-privacy-theme-23fd116',
] as const;
test('each profile names the Function artifacts its runtime profile admits', () => {
  const original = {
    sourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    apiVersion: '2026-07',
    transform: {
      inputQuerySha256: '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
      wasmSha256: '49248769ae4ce578af7c5e7fa77f8c230c8fd4f45b2d673c22cfed87ff946576',
    },
    validation: {
      inputQuerySha256: 'a0cd5d7262514c134efc8e9ce964b25b877ce56fc10d0cba6bdd1af82f2dc8c5',
      wasmSha256: '3193f60bbb29cdc473ce7ae73e88d1064ca7be2f03da2aade4e17ae1390366c6',
    },
  };
  const withoutTargets = (name: string) => {
    const { targetModules: _, ...functions } = releaseProfile(name).functions;
    return functions;
  };
  assert.deepEqual(withoutTargets('native-cart-line-v3-aa3b6166'), {
    sourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    apiVersion: '2026-07',
    transform: {
      inputQuerySha256: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
      wasmSha256: '5c8708b578383d54f78b79534a3141515296f7b3864bce9852af0c678dbed677',
    },
    validation: {
      inputQuerySha256: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
      wasmSha256: '6c362b36a5cf3eba77dcf9accc64bf0ae3225d77c97dd01bcc9d3e0e1ea83de4',
    },
  });
  assert.deepEqual(withoutTargets('native-functions-renew-8fffc9de'), {
    sourceCommit: '8fffc9debc2bad4914aaa22dca82d8fdf272de5d',
    apiVersion: '2026-07',
    transform: {
      inputQuerySha256: '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
      wasmSha256: 'f5979b61ba46c9ca315324500b1bedf806949ebf8fb8979494e0bdaf68e392f6',
    },
    validation: {
      inputQuerySha256: '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4',
      wasmSha256: '4a3e7495245e8716b976ff3c3816c4e144114883edd317afc38fdf84b369f9ec',
    },
  });
  for (const name of runtimeProfileNames) {
    const functions = releaseProfile(name).functions;
    if (name !== 'native-functions-renew-8fffc9de' && name !== 'native-cart-line-v3-aa3b6166')
      assert.deepEqual(withoutTargets(name), original);
    assert.equal(functions.sourceCommit, resolveRuntimeReleaseProfile(name).functionsSourceCommit);
    assert.equal(releaseProfile(name).versionId, resolveRuntimeReleaseProfile(name).activeVersionRef);
  }
});
for (const profile of [
  'native-cart-line-v3-aa3b6166',
  'native-functions-renew-8fffc9de',
  'native-cart-repair-eb386d22',
  'native-canonical-313b12ad',
  'native-review-nav-8a7ee446',
  'native-loading-defd05b0',
  'native-review-cart-1f4595f',
  'native-startup-771bb8f',
  'native-recovery-e2c3dc5',
  'native-speed-e52be93',
  'native-performance-b2729a6',
  'native-parity-466a687',
  'native-behavior-6b6c15e',
  'native-selected-fixed-81830c6',
  'native-cart-fd9cc61',
  'native-fixed-5c04fa8',
  'native-theme-ced0143',
  'selected-ui-aab4a4b',
  'selected-ui-f48efa2',
  'm8-read-orders-617057f',
  'm8-app-proxy-3d2a02e',
  'm8-theme-c8d8713',
  'm8-cookie-91b35ab',
  'm8-preview-28443bd',
  'lean-markets-7b17cd9',
  'lean-privacy-theme-23fd116',
]) {
  const v3 = profile === 'native-cart-line-v3-aa3b6166';
  const renew = v3 || profile === 'native-functions-renew-8fffc9de';
  const cartRepair = renew || profile === 'native-cart-repair-eb386d22';
  const inputQueries = v3
    ? {
        transform: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
        validation: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
      }
    : renew
      ? { validation: '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4' }
      : undefined;
  const canonical = cartRepair || profile === 'native-canonical-313b12ad';
  const reviewNav = canonical || profile === 'native-review-nav-8a7ee446';
  const loading = reviewNav || profile === 'native-loading-defd05b0';
  const reviewCart = loading || profile === 'native-review-cart-1f4595f';
  const startup = reviewCart || profile === 'native-startup-771bb8f';
  const recovery = startup || profile === 'native-recovery-e2c3dc5';
  const speed = recovery || profile === 'native-speed-e52be93';
  const performance = speed || profile === 'native-performance-b2729a6';
  const parity = performance || profile === 'native-parity-466a687';
  const behavior = parity || profile === 'native-behavior-6b6c15e';
  const selectedOnly = behavior || profile === 'native-selected-fixed-81830c6';
  const cart = selectedOnly || profile === 'native-cart-fd9cc61';
  const fixed = cart || profile === 'native-fixed-5c04fa8';
  const nativeTheme = fixed || profile === 'native-theme-ced0143';
  const refreshed = nativeTheme || profile === 'selected-ui-aab4a4b';
  const selected = refreshed || profile === 'selected-ui-f48efa2';
  const privacy = selected || profile === 'lean-privacy-theme-23fd116';
  const lean = privacy || profile === 'lean-markets-7b17cd9';
  const preview = lean || profile === 'm8-preview-28443bd';
  const cookie = preview || profile === 'm8-cookie-91b35ab';
  const theme = cookie || profile === 'm8-theme-c8d8713';
  const proxy = profile !== 'm8-read-orders-617057f';
  const versionId = v3
    ? '1202999689217'
    : renew
      ? '1202733449217'
      : cartRepair
        ? '1202503778305'
        : canonical
          ? '1201385144321'
          : reviewNav
            ? '1201192632321'
            : loading
              ? '1201128341505'
              : reviewCart
                ? '1200729554945'
                : startup
                  ? '1200333160449'
                  : recovery
                    ? '1199953805313'
                    : speed
                      ? '1199807692801'
                      : performance
                        ? '1199754706945'
                        : parity
                          ? '1199503441921'
                          : behavior
                            ? '1199244476417'
                            : selectedOnly
                              ? '1199166783489'
                              : cart
                                ? '1199122513921'
                                : fixed
                                  ? '1198986199041'
                                  : nativeTheme
                                    ? '1198938357761'
                                    : refreshed
                                      ? '1197668466689'
                                      : selected
                                        ? '1196974997505'
                                        : privacy
                                          ? '1171218169857'
                                          : lean
                                            ? '1169137696769'
                                            : preview
                                              ? '1168157736961'
                                              : cookie
                                                ? '1166710865921'
                                                : theme
                                                  ? '1166552825857'
                                                  : proxy
                                                    ? '1166090010625'
                                                    : '1165513097217';
  const profileTest = (name: string, fn: TestFn) => test(`${profile}: ${name}`, fn);
  profileTest(
    'per-shop append binds the store observation to the profile app, version label and Function build',
    async () => {
      const time = Date.parse('2026-10-11T12:00:00.000Z');
      const f = await fixture({ time, inputQueries });
      try {
        const binding = await f.ports.readTenant();
        assert.deepEqual(await f.ports.readFunctions('synthetic', binding), f.functions);
        const input: ReleaseAppendInput = {
          recordId: f.config.recordId,
          operator: f.config.operator,
          readiness: {
            version: 'm5-admin-technical-readiness-v1',
            shop: binding.shop,
            tenantShopId: binding.tenantShopId,
            installationGeneration: binding.installationGeneration,
            shopId: binding.shopId,
            externalInstallationId: binding.externalInstallationId,
            functions: { observation: structuredClone(f.functions.observation) },
          },
        };
        const qualified = qualifyReleaseAppendInput(input, time, profile);
        assert.equal(qualified.expected.appVersionRef, versionId);
        assert.equal(qualified.record.activeAppVersionRef, versionId);
        assert.equal(qualified.record.attestation.evidenceKind, 'RELEASE_BOUND');
        assert.equal(qualified.observations.expiresAt, new Date(time + 30_000).toISOString());
        // Live Admin returns no input query (observation v2): the record still names the profile's targets.
        const modern = structuredClone(input);
        modern.readiness.functions.observation.schemaVersion = 2;
        modern.readiness.functions.observation.transform.inputQuerySha256 = null;
        modern.readiness.functions.observation.validation.inputQuerySha256 = null;
        const v2 = qualifyReleaseAppendInput(modern, time, profile).expected;
        assert.equal(v2.schemaVersion, 2);
        assert.deepEqual(v2.schemaVersion === 2 && v2.targetModules, releaseProfile(profile).functions.targetModules);
        const otherQuery = structuredClone(input);
        otherQuery.readiness.functions.observation.validation.inputQuerySha256 = v3
          ? '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4'
          : renew
            ? 'a0cd5d7262514c134efc8e9ce964b25b877ce56fc10d0cba6bdd1af82f2dc8c5'
            : '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4';
        assert.throws(() => qualifyReleaseAppendInput(otherQuery, time, profile));
        const otherApp = structuredClone(input);
        otherApp.readiness.functions.observation.appClientId = SHOPIFY_APPS.staging.appClientId;
        assert.throws(() => qualifyReleaseAppendInput(otherApp, time, profile));
        const stale = structuredClone(input);
        stale.readiness.functions.observation.observedAt = new Date(time - 30_000).toISOString();
        assert.throws(() => qualifyReleaseAppendInput(stale, time, profile));
        // An app-wide observation is no longer part of the input.
        assert.throws(() => qualifyReleaseAppendInput({ ...input, activeObservation: {} }, time, profile));
        assert.throws(() => qualifyReleaseAppendInput(input, time, 'arbitrary'));
      } finally {
        await f.close();
      }
    },
  );

  profileTest('collector verifies the store installation and its scopes before its one append', async () => {
    for (const state of [
      'active',
      'without_optional_grant',
      'storefront_grant',
      'widened_grant',
      'missing_grant',
      ...(proxy ? ['missing_proxy_grant'] : []),
      ...(lean ? ['missing_markets_grant'] : []),
    ]) {
      const time = Date.parse('2026-10-11T12:00:00.000Z');
      const f = await fixture({ time, recordId: randomUUID(), inputQueries });
      let appended = 0;
      const originalInstallation = f.ports.readInstallation;
      f.ports.readInstallation = async (...args) => {
        const value = await originalInstallation(...args);
        return {
          ...value,
          grants:
            state === 'missing_grant'
              ? value.grants
              : state === 'missing_proxy_grant'
                ? [...value.grants, 'read_orders']
                : [
                    ...value.grants.filter(
                      (grant) => state !== 'without_optional_grant' || grant !== 'read_product_listings',
                    ),
                    'read_orders',
                    ...(proxy ? ['read_app_proxy', 'write_app_proxy'] : []),
                    ...(lean && state !== 'missing_markets_grant' ? ['read_markets'] : []),
                    ...(state === 'widened_grant' ? ['write_orders'] : []),
                    // #962: a store whose staff accepted the Storefront scope keeps verifying, as does one that
                    // has not yet (every other state).
                    ...(state === 'storefront_grant' ? ['unauthenticated_read_product_listings'] : []),
                  ],
        };
      };
      f.ports.append = async (input) => {
        qualifyReleaseAppendInput(input, time, profile);
        appended++;
        return {
          classification: 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED',
          recordId: text(object(input).recordId),
          writeAttempted: true,
          writeAcknowledged: true,
        };
      };
      try {
        const result = await collectFreshTrustedRelease(f.config, f.ports, profile);
        const ok = ['active', 'without_optional_grant', 'storefront_grant'].includes(state);
        assert.equal(
          result.classification,
          ok ? 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' : 'TRUSTED_RELEASE_COLLECT_STOPPED',
          state,
        );
        assert.equal(appended, ok ? 1 : 0, state);
      } finally {
        await f.close();
      }
    }
  });

  profileTest(
    'selected M8 private Unix receiver accepts only its reviewed target and exact current generation',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'm8-private-release-'));
      const socket = join(directory, 'collector.sock');
      const binding = {
        shopId: 'synthetic-tenant',
        installationGeneration: '1',
        appClientId: '1443cf6d03d39edae7c101a943c5c684',
        authorizationGeneration: '22222222-2222-4222-8222-222222222222',
        authorizationEpoch: 0,
        externalInstallationId: 'gid://shopify/AppInstallation/321',
      };
      let calls = 0;
      const server = createReleaseVerificationServer({
        profileName: profile,
        readBinding: async () => binding,
        records: { read: async () => null },
        collect: async (input) => {
          calls++;
          return {
            classification: 'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
            appendAttempted: true,
            appendAcknowledged: true,
            ambiguousWrite: false,
            retryAuthorized: false,
            recordId: input.requestId,
          };
        },
      });
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      const request = {
        requestId: randomUUID(),
        binding,
        expectedActiveAppVersionRef: versionId,
        deadlineMs: Date.now() + 60_000,
      };
      try {
        assert.equal((await createReleaseVerificationClient(socket, versionId).collect(request)).state, 'COMPLETE');
        await assert.rejects(
          createReleaseVerificationClient(socket).collect({ ...request, expectedActiveAppVersionRef: '1163229200385' }),
        );
        await assert.rejects(
          createReleaseVerificationClient(socket, versionId).collect({
            ...request,
            binding: { ...binding, authorizationEpoch: 1 },
          }),
        );
        assert.equal(calls, 1);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}

test('every profile names the Shopify app its versions belong to, the same app the web expects', () => {
  assert.deepEqual(SHOPIFY_APPS, RUNTIME_SHOPIFY_APPS);
  const names = releaseProfileNames();
  assert.ok(names.length > 50);
  for (const name of names) {
    const profile = releaseProfile(name);
    // Staging profiles are named `staging-*`; every other reviewed profile is a production release.
    assert.deepEqual(profile.app, name.startsWith('staging-') ? SHOPIFY_APPS.staging : SHOPIFY_APPS.production, name);
    const runtime = resolveRuntimeReleaseProfile(name);
    assert.equal(runtime.activeVersionRef, profile.versionId, name);
    assert.deepEqual(runtime.app, profile.app, name);
  }
});

test('the verifier refuses to start for a deployment whose named app is not the profile app', () => {
  const profile = releaseProfile('native-qa-guidance-81434785');
  const production = {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '429028933633',
  };
  assertProfileAppIdentity(profile, production);
  // The packaged verifier receives neither variable today; the profile alone names the app.
  assertProfileAppIdentity(profile, {});
  for (const env of [
    { ...production, SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId },
    { ...production, INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.staging.appId },
    { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId },
    { INSIGNIA_SHOPIFY_APP_ID: '' },
  ])
    assert.throws(() => assertProfileAppIdentity(profile, env), /release_profile_app_mismatch/);
});

test('Insignia Staging version 4 runs the rustRefreshFunctions build with the staging-3 app and grants', () => {
  const staging = releaseProfile('staging-insignia-staging-4');
  const previous = releaseProfile('staging-insignia-staging-3');
  assert.equal(staging.versionId, '1284106977281');
  assert.equal(staging.app, SHOPIFY_APPS.staging);
  assert.deepEqual(staging.grants, previous.grants);
  assert.equal(staging.functions, FUNCTION_BUILDS.rustRefreshFunctions);
  assert.equal(staging.functions.sourceCommit, '47527babe77a8db745a7f0cb03ad9e0cea787a07');
  // insignia-staging-4's Function modules, read back from App Management on 2026-12-07.
  assert.deepEqual(
    [staging.functions.targetModules.transform.moduleId, staging.functions.targetModules.validation.moduleId],
    ['882990d6-2a9d-454a-b662-db15d91e2bfd', '975e2b2b-ea92-4762-8066-d13aa91db960'],
  );
  const runtime = resolveRuntimeReleaseProfile('staging-insignia-staging-4');
  assert.equal(runtime.activeVersionRef, staging.versionId);
  assert.equal(runtime.functionsSourceCommit, staging.functions.sourceCommit);
  assert.deepEqual(runtime.app, staging.app);
  assertProfileAppIdentity(staging, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '454004244481',
  });
  assert.throws(
    () => assertProfileAppIdentity(staging, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId }),
    /release_profile_app_mismatch/,
  );
});

test('Insignia Staging version 5 keeps the version 4 app, grants and Function build', () => {
  const name = 'staging-insignia-staging-5-6a32f870';
  const previous = releaseProfile('staging-insignia-staging-4');
  const staging = releaseProfile(name);
  assert.deepEqual(staging, { ...previous, versionId: '1289858547713' });
  assert.equal(staging.functions, previous.functions);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('staging-insignia-staging-4'),
    name,
    activeVersionRef: '1289858547713',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: staging.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: staging.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, staging.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

for (const [name, previousName, versionId] of [
  ['staging-insignia-staging-10-bc27d511', 'staging-insignia-staging-9-3b5f199e', '1296666296321'],
  ['staging-insignia-staging-11-f6b20fe9', 'staging-insignia-staging-10-bc27d511', '1299179339777'],
  ['staging-insignia-staging-12-4b9fb6c7', 'staging-insignia-staging-11-f6b20fe9', '1302893035521'],
] as const) {
  test(`${name} keeps the previous app, verifier grants and Function build`, () => {
    const previous = releaseProfile(previousName);
    const staging = releaseProfile(name);
    assert.deepEqual(staging, { ...previous, versionId });
    assert.equal(staging.functions, previous.functions);
    assert.equal(staging.functions, FUNCTION_BUILDS.apiVersion202610Functions);
    // The collector treats the Market availability scope as optional (#962).
    assert(!staging.grants.includes('unauthenticated_read_product_listings'));
    assert.deepEqual(resolveRuntimeReleaseProfile(name), {
      ...resolveRuntimeReleaseProfile(previousName),
      name,
      activeVersionRef: versionId,
    });
    assertProfileAppIdentity(staging, {
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: '454004244481',
    });
    const request = {
      requestId: randomUUID(),
      binding: {
        shopId: 'synthetic-tenant',
        installationGeneration: '1',
        appClientId: staging.app.appClientId,
        authorizationGeneration: '22222222-2222-4222-8222-222222222222',
        authorizationEpoch: 0,
        externalInstallationId: 'gid://shopify/AppInstallation/321',
      },
      expectedActiveAppVersionRef: versionId,
      deadlineMs: Date.now() + 60_000,
    };
    assert.deepEqual(parseReleaseVerificationRequest(request, versionId), request);
    assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
    assert.throws(() =>
      parseReleaseVerificationRequest(
        { ...request, binding: { ...request.binding, appClientId: SHOPIFY_APPS.production.appClientId } },
        versionId,
      ),
    );
  });
}

for (const [release, binding, previousName, moduleHash] of [
  [
    11,
    staging11Binding,
    'staging-insignia-staging-10-bc27d511',
    '2130adf4fcd8fd8a26ccde5bd5ef415b0c805c0f9046e489f7dda3ecb7d21151',
  ],
  [
    12,
    staging12Binding,
    'staging-insignia-staging-11-f6b20fe9',
    '811e7c82e5bc0cfa6c9a30f26de14eb2cc52a34d364a026064f9419219d1cfa7',
  ],
] as const) {
  test(`the Staging ${release} readback binds the candidate and both existing Function registrations`, () => {
    const candidate = releaseProfile(`staging-${binding.versionTag}`);
    assert.equal(binding.versionId, candidate.versionId);
    assert.equal(binding.activeVersionIdAtObservation, releaseProfile(previousName).versionId);
    assert.equal(binding.functionsSourceCommit, candidate.functions.sourceCommit);
    assert.deepEqual(binding.functionModuleIds, {
      transform: candidate.functions.targetModules.transform.moduleId,
      validation: candidate.functions.targetModules.validation.moduleId,
    });
    assert.equal(binding.versionTag, `insignia-staging-${release}-${binding.foundationCommit.slice(0, 8)}`);
    assert.equal(binding.moduleHash, moduleHash);
  });
}

test('Insignia Staging version 9 keeps the version 8 app, grants and Function build', () => {
  const name = 'staging-insignia-staging-9-3b5f199e';
  const previous = releaseProfile('staging-insignia-staging-8-959c9972');
  const staging = releaseProfile(name);
  assert.deepEqual(staging, { ...previous, versionId: '1295623684097' });
  // A theme-only version: the same Function build object, so the same Wasm and Function modules.
  assert.equal(staging.functions, previous.functions);
  assert.equal(staging.functions, FUNCTION_BUILDS.apiVersion202610Functions);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('staging-insignia-staging-8-959c9972'),
    name,
    activeVersionRef: '1295623684097',
  });
  assertProfileAppIdentity(staging, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '454004244481',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: staging.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: staging.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, staging.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('Insignia Staging version 8 runs the 2026-10 Function build with the version 7 app and grants', () => {
  const name = 'staging-insignia-staging-8-959c9972';
  const previous = releaseProfile('staging-insignia-staging-7-b9374691');
  const staging = releaseProfile(name);
  assert.deepEqual(staging, {
    ...previous,
    versionId: '1295007547393',
    functions: FUNCTION_BUILDS.apiVersion202610Functions,
  });
  assert.equal(staging.functions, FUNCTION_BUILDS.apiVersion202610Functions);
  assert.equal(functionApiVersion(staging.functions), '2026-10');
  // Staging 7 and every production profile keep the 47527bab Functions at 2026-07.
  assert.equal(previous.functions, FUNCTION_BUILDS.rustRefreshFunctions);
  for (const production of [
    'prod-staging7-b9374691-20261213',
    'prod-staging6-3280e251-20261213',
    'prod-staging5-33e9328b-20261211',
  ]) {
    const profile = releaseProfile(production);
    assert.equal(profile.functions, FUNCTION_BUILDS.productionStaging5Functions, production);
    assert.equal(functionApiVersion(profile.functions), '2026-07', production);
    assert.equal(profile.functions.sourceCommit, '47527babe77a8db745a7f0cb03ad9e0cea787a07', production);
    assert.equal(resolveRuntimeReleaseProfile(production).functionsSourceCommit, profile.functions.sourceCommit);
  }
  assert.equal(releaseProfile('prod-staging7-b9374691-20261213').versionId, '1293466009601');
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('staging-insignia-staging-7-b9374691'),
    name,
    activeVersionRef: '1295007547393',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
  });
  assertProfileAppIdentity(staging, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '454004244481',
  });
  assert.throws(
    () => assertProfileAppIdentity(staging, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId }),
    /release_profile_app_mismatch/,
  );
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: staging.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: staging.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, staging.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('Insignia Staging version 7 keeps the version 6 app, grants and Function build', () => {
  const name = 'staging-insignia-staging-7-b9374691';
  const previous = releaseProfile('staging-insignia-staging-6-3280e251');
  const staging = releaseProfile(name);
  assert.deepEqual(staging, { ...previous, versionId: '1293462929409' });
  assert.equal(staging.functions, previous.functions);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('staging-insignia-staging-6-3280e251'),
    name,
    activeVersionRef: '1293462929409',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: staging.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: staging.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, staging.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('Insignia Staging version 6 keeps the version 5 app, grants and Function build', () => {
  const name = 'staging-insignia-staging-6-3280e251';
  const previous = releaseProfile('staging-insignia-staging-5-6a32f870');
  const staging = releaseProfile(name);
  assert.deepEqual(staging, { ...previous, versionId: '1293328842753' });
  assert.equal(staging.functions, previous.functions);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('staging-insignia-staging-5-6a32f870'),
    name,
    activeVersionRef: '1293328842753',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: staging.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: staging.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, staging.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('the production Staging 5 candidate binds its own version and Function modules', () => {
  const name = 'prod-staging5-33e9328b-20261211';
  const production = releaseProfile(name);
  const previous = releaseProfile('native-qa-guidance-81434785');
  const staging = releaseProfile('staging-insignia-staging-5-6a32f870');
  assert.equal(production.versionId, '1291182505985');
  assert.equal(production.app, SHOPIFY_APPS.production);
  assert.deepEqual(production.grants, previous.grants);
  assert.equal(production.functions.sourceCommit, staging.functions.sourceCommit);
  assert.deepEqual(production.functions.transform, staging.functions.transform);
  assert.deepEqual(production.functions.validation, staging.functions.validation);
  assert.deepEqual(
    [production.functions.targetModules.transform.moduleId, production.functions.targetModules.validation.moduleId],
    ['197e3925-ad16-4461-9e87-53f80da4d330', '3474848a-51a6-40ef-a19c-6f29082d0fcb'],
  );
  assert.equal(resolveRuntimeReleaseProfile(name).functionsSourceCommit, production.functions.sourceCommit);

  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
  assert.throws(() =>
    parseReleaseVerificationRequest(
      { ...request, binding: { ...request.binding, appClientId: staging.app.appClientId } },
      production.versionId,
    ),
  );
});

for (const [release, name, binding, versionId, previousName, previousBinding, stagingBinding] of [
  [
    11,
    'prod-staging11-f6b20fe9-20261216',
    productionStaging11Binding,
    '1299267125249',
    'prod-staging10-bc27d511-20261215',
    productionStaging10Binding,
    staging11Binding,
  ],
  [
    12,
    'prod-staging12-4b9fb6c7-20261219',
    productionStaging12Binding,
    '1303231791105',
    'prod-staging11-f6b20fe9-20261216',
    productionStaging11Binding,
    staging12Binding,
  ],
] as const) {
  test(`production Staging ${release} accepts only its own request with the previous Function build and app`, () => {
    assert.equal(binding.versionId, versionId);
    assert.equal(binding.versionTag, name);
    assert.equal(binding.foundationCommit, stagingBinding.foundationCommit);
    assert.equal(binding.activeVersionIdAtObservation, previousBinding.versionId);
    assert.deepEqual(binding.functionModuleIds, previousBinding.functionModuleIds);
    assert.notEqual(binding.moduleHash, previousBinding.moduleHash);
    const previous = releaseProfile(previousName);
    const production = releaseProfile(name);
    assert.deepEqual(production, { ...previous, versionId });
    assert.equal(production.functions, FUNCTION_BUILDS.productionStaging8Functions);
    assert.equal(binding.functionsSourceCommit, production.functions.sourceCommit);
    assert.deepEqual(resolveRuntimeReleaseProfile(name), {
      ...resolveRuntimeReleaseProfile(previousName),
      name,
      activeVersionRef: versionId,
    });
    assertProfileAppIdentity(production, {
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: '429028933633',
    });
    assert.throws(
      () => assertProfileAppIdentity(production, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId }),
      /release_profile_app_mismatch/,
    );
    const request = {
      requestId: randomUUID(),
      binding: {
        shopId: 'synthetic-tenant',
        installationGeneration: '1',
        appClientId: production.app.appClientId,
        authorizationGeneration: '22222222-2222-4222-8222-222222222222',
        authorizationEpoch: 0,
        externalInstallationId: 'gid://shopify/AppInstallation/321',
      },
      expectedActiveAppVersionRef: versionId,
      deadlineMs: Date.now() + 60_000,
    };
    assert.deepEqual(parseReleaseVerificationRequest(request, versionId), request);
    assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
  });
}

test('the production Staging 10 candidate keeps the production Staging 9 app, grants and Function modules', () => {
  const name = 'prod-staging10-bc27d511-20261215';
  const previous = releaseProfile('prod-staging9-3b5f199e-20261214');
  const production = releaseProfile(name);
  assert.deepEqual(production, { ...previous, versionId: '1296795500545' });
  assert.equal(production.functions, previous.functions);
  assert.equal(production.functions, FUNCTION_BUILDS.productionStaging8Functions);
  // Shopify kept both Function modules: the binding records the same IDs and Function source as Staging 9's.
  assert.deepEqual(productionStaging10Binding.functionModuleIds, productionStaging9Binding.functionModuleIds);
  assert.equal(productionStaging10Binding.functionsSourceCommit, production.functions.sourceCommit);
  assert.equal(productionStaging10Binding.versionId, production.versionId);
  assert.equal(productionStaging10Binding.activeVersionIdAtObservation, previous.versionId);
  assert.notEqual(productionStaging10Binding.moduleHash, productionStaging9Binding.moduleHash);
  // #962: the new required scope is not a profile grant; the collector admits it as optional either way.
  assert(!production.grants.includes('unauthenticated_read_product_listings'));
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('prod-staging9-3b5f199e-20261214'),
    name,
    activeVersionRef: '1296795500545',
  });
  assertProfileAppIdentity(production, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '429028933633',
  });
  assert.throws(
    () => assertProfileAppIdentity(production, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId }),
    /release_profile_app_mismatch/,
  );
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('the production Staging 9 candidate keeps the production Staging 8 app, grants and Function modules', () => {
  const name = 'prod-staging9-3b5f199e-20261214';
  const previous = releaseProfile('prod-staging8-959c9972-20261214');
  const production = releaseProfile(name);
  assert.deepEqual(production, { ...previous, versionId: '1295624372225' });
  assert.equal(production.functions, previous.functions);
  assert.equal(production.functions, FUNCTION_BUILDS.productionStaging8Functions);
  // Shopify kept both Function modules: the binding records the same IDs and Function source as Staging 8's.
  assert.deepEqual(productionStaging9Binding.functionModuleIds, productionStaging8Binding.functionModuleIds);
  assert.equal(productionStaging9Binding.functionsSourceCommit, production.functions.sourceCommit);
  assert.equal(productionStaging9Binding.versionId, production.versionId);
  assert.equal(productionStaging9Binding.activeVersionIdAtObservation, previous.versionId);
  assert.notEqual(productionStaging9Binding.moduleHash, productionStaging8Binding.moduleHash);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('prod-staging8-959c9972-20261214'),
    name,
    activeVersionRef: '1295624372225',
  });
  assertProfileAppIdentity(production, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '429028933633',
  });
  assert.throws(
    () => assertProfileAppIdentity(production, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId }),
    /release_profile_app_mismatch/,
  );
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('the production Staging 8 candidate runs the 2026-10 Function build under its own production Function modules', () => {
  const name = 'prod-staging8-959c9972-20261214';
  const previous = releaseProfile('prod-staging7-b9374691-20261213');
  const production = releaseProfile(name);
  const staging = releaseProfile('staging-insignia-staging-8-959c9972');
  assert.deepEqual(production, {
    ...previous,
    versionId: '1295160803329',
    functions: FUNCTION_BUILDS.productionStaging8Functions,
  });
  assert.equal(production.functions, FUNCTION_BUILDS.productionStaging8Functions);
  assert.equal(functionApiVersion(production.functions), '2026-10');
  // Staging 8's Function source, API version, Wasm and input queries, under the production app's new modules.
  const { targetModules: productionModules, ...productionBuild } = production.functions;
  const { targetModules: stagingModules, ...stagingBuild } = staging.functions;
  assert.deepEqual(productionBuild, stagingBuild);
  assert.deepEqual(
    [productionModules.transform.moduleId, productionModules.validation.moduleId],
    ['85a11ead-63e0-44c4-894d-f8e78ad4caa1', 'a3e0f5a9-ed37-4376-a448-092e3a73b470'],
  );
  assert.deepEqual(productionStaging8Binding.functionModuleIds, {
    transform: productionModules.transform.moduleId,
    validation: productionModules.validation.moduleId,
  });
  for (const kind of ['transform', 'validation'] as const) {
    assert.deepEqual(
      { ...productionModules[kind], moduleId: stagingModules[kind].moduleId },
      stagingModules[kind],
      kind,
    );
    assert.notEqual(productionModules[kind].moduleId, previous.functions.targetModules[kind].moduleId, kind);
  }
  assert.equal(productionStaging8Binding.versionId, production.versionId);
  assert.equal(productionStaging8Binding.functionsSourceCommit, production.functions.sourceCommit);
  assert.equal(productionStaging8Binding.activeVersionIdAtObservation, previous.versionId);
  // The current production profile keeps the 47527bab Functions at 2026-07 until the switch.
  assert.equal(previous.versionId, '1293466009601');
  assert.equal(previous.functions, FUNCTION_BUILDS.productionStaging5Functions);
  assert.equal(functionApiVersion(previous.functions), '2026-07');
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('prod-staging7-b9374691-20261213'),
    name,
    activeVersionRef: '1295160803329',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
  });
  assertProfileAppIdentity(production, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '429028933633',
  });
  assert.throws(
    () => assertProfileAppIdentity(production, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId }),
    /release_profile_app_mismatch/,
  );
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('the production Staging 7 candidate keeps the production Staging 6 app, grants and Function modules', () => {
  const name = 'prod-staging7-b9374691-20261213';
  const previous = releaseProfile('prod-staging6-3280e251-20261213');
  const production = releaseProfile(name);
  assert.deepEqual(production, { ...previous, versionId: '1293466009601' });
  assert.equal(production.functions, previous.functions);
  // Shopify kept both Function modules: the binding records the same IDs and Function source as Staging 6's.
  assert.deepEqual(productionStaging7Binding.functionModuleIds, productionStaging6Binding.functionModuleIds);
  assert.equal(productionStaging7Binding.functionsSourceCommit, production.functions.sourceCommit);
  assert.equal(productionStaging7Binding.activeVersionIdAtObservation, previous.versionId);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('prod-staging6-3280e251-20261213'),
    name,
    activeVersionRef: '1293466009601',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test('the production Staging 6 candidate keeps the production Staging 5 app, grants and Function modules', () => {
  const name = 'prod-staging6-3280e251-20261213';
  const previous = releaseProfile('prod-staging5-33e9328b-20261211');
  const production = releaseProfile(name);
  assert.deepEqual(production, { ...previous, versionId: '1293353353217' });
  assert.equal(production.functions, previous.functions);
  // Shopify kept both Function modules: the binding records the same IDs and Function source as Staging 5's.
  assert.deepEqual(productionStaging6Binding.functionModuleIds, productionStaging5Binding.functionModuleIds);
  assert.equal(productionStaging6Binding.functionsSourceCommit, production.functions.sourceCommit);
  assert.equal(productionStaging6Binding.activeVersionIdAtObservation, previous.versionId);
  assert.deepEqual(resolveRuntimeReleaseProfile(name), {
    ...resolveRuntimeReleaseProfile('prod-staging5-33e9328b-20261211'),
    name,
    activeVersionRef: '1293353353217',
  });
  const request = {
    requestId: randomUUID(),
    binding: {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: production.app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    },
    expectedActiveAppVersionRef: production.versionId,
    deadlineMs: Date.now() + 60_000,
  };
  assert.deepEqual(parseReleaseVerificationRequest(request, production.versionId), request);
  assert.throws(() => parseReleaseVerificationRequest(request, previous.versionId));
});

test("the Insignia Staging profile is the staging app with production's scopes and Function build", () => {
  // The staging toml must declare exactly production's scopes; otherwise its grants need their own list.
  const scopes = (config: string) =>
    readFileSync(new URL(`../../${config}`, import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => /^(scopes|optional_scopes) = /.test(line));
  assert.equal(scopes('shopify.app.staging.toml').length, 2);
  assert.deepEqual(scopes('shopify.app.staging.toml'), scopes('shopify.app.prod.toml'));
  const staging = releaseProfile('staging-insignia-staging-3');
  const production = releaseProfile('native-qa-guidance-81434785');
  assert.deepEqual(staging.app, {
    appId: '454004244481',
    appClientId: '10e4569ab23b399437095bed15d68842',
    appHandle: 'insignia-staging-2',
    appOrigin: 'https://app-staging.insigniacustomizer.com',
  });
  assert.equal(staging.versionId, '1274776518657');
  assert.deepEqual(staging.grants, production.grants);
  assert.equal(staging.functions, production.functions);
  assert.equal(staging.functions, FUNCTION_BUILDS.dependencyRefreshFunctions);
  const runtime = resolveRuntimeReleaseProfile('staging-insignia-staging-3');
  assert.equal(runtime.activeVersionRef, staging.versionId);
  assert.equal(runtime.functionsSourceCommit, staging.functions.sourceCommit);
  // The verifier starts for the staging deployment and refuses production's app identity.
  assertProfileAppIdentity(staging, {
    SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
    INSIGNIA_SHOPIFY_APP_ID: '454004244481',
  });
  assert.throws(
    () => assertProfileAppIdentity(staging, { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId }),
    /release_profile_app_mismatch/,
  );
});
