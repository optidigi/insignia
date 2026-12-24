import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReleaseVerificationClient } from '../../apps/web/src/server/admin/release-verification.ts';
import { ACCEPTED_SHOPIFY_API_VERSIONS } from '../../packages/application/src/shopify/api-version.ts';
import {
  RUNTIME_RELEASE_PROFILES,
  resolveRuntimeReleaseProfile,
  SHOPIFY_APPS,
} from '../../packages/shopify/src/runtime-release-profile.ts';
import { qualifyReleaseAppendInput, type ReleaseAppendInput } from './append.mts';
import { collectFreshTrustedRelease, OPTIONAL_GRANTS } from './collector.mts';
import { fixture } from './collector-fixture.mts';
import { PRODUCTION } from './profile-fixture.mts';
import {
  assertProfileAppIdentity,
  CURRENT_FUNCTION_BUILD,
  FUNCTION_API_VERSIONS,
  functionApiVersion,
  releaseProfile,
} from './profiles.mts';
import { createReleaseVerificationServer } from './server.mts';
import { object, text } from './validation.mts';

const root = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

test('every profile matches the binding file read back from Shopify, and every binding file has a profile', () => {
  const directory = 'deployment/m5-runtime';
  const bindings = readdirSync(new URL(directory, root)).filter((name) => name.endsWith('-release-binding.json'));
  const registered = bindings.map((file) => {
    const binding = JSON.parse(read(`${directory}/${file}`));
    assert.equal(file, `${binding.versionTag}-release-binding.json`);
    assert.ok(binding.versionTag.includes(binding.foundationCommit.slice(0, 8)), file);
    assert.match(binding.moduleHash, /^[0-9a-f]{64}$/, file);
    // Production's profile name is the version tag; staging's has a `staging-` prefix, so it can never pass for one.
    const staging = binding.versionTag.startsWith('insignia-staging-');
    const name = staging ? `staging-${binding.versionTag}` : binding.versionTag;
    const profile = releaseProfile(name);
    assert.equal(profile.versionId, binding.versionId, name);
    assert.equal(profile.app, staging ? SHOPIFY_APPS.staging : SHOPIFY_APPS.production, name);
    assert.equal(profile.functions.sourceCommit, binding.functionsSourceCommit, name);
    assert.deepEqual(
      binding.functionModuleIds,
      {
        transform: profile.functions.targetModules.transform.moduleId,
        validation: profile.functions.targetModules.validation.moduleId,
      },
      name,
    );
    return name;
  });
  assert.deepEqual(registered.sort(), RUNTIME_RELEASE_PROFILES.map(({ name }) => name).sort());
  assert.equal(new Set(RUNTIME_RELEASE_PROFILES.map((entry) => entry.activeVersionRef)).size, registered.length);
});

/** The hashes each released build was reviewed with, written out so that changing CURRENT_FUNCTION_BUILD for new source
 * cannot give released profiles a Wasm they do not run. Never edit an entry: add one for a new build. */
const RELEASED_FUNCTION_BUILDS: Record<string, Pick<typeof CURRENT_FUNCTION_BUILD, 'transform' | 'validation'>> = {
  '75db1b4c1a9113fc1d3f9576a7b45ab598997bc2': {
    transform: {
      inputQuerySha256: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
      wasmSha256: 'f9069a887be2b3cbb028de72661cac43a83618d17e6ee37f1468f3f61fd8b9f4',
    },
    validation: {
      inputQuerySha256: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
      wasmSha256: 'aa62c30bdf85f17577c66677894e3caf67b315e668792881c298a9f6b3812afc',
    },
  },
  '353d1b8e48b6f2fb778823703505baee4474a4f3': {
    transform: {
      inputQuerySha256: 'cabeeee0ec266246d60ee9ceca2a77e8354067785fa40061cbf4d434aec8fe8a',
      wasmSha256: '175cdb40550b942c865322afa3a7ffd8cbef0f01d8e18dd5efa8738c6765ad78',
    },
    validation: {
      inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
      wasmSha256: 'd236c364ecfb861b148deff906733a34ccffc7a250407892e42db62d23783dcf',
    },
  },
  '4d16bfb64c5e5d8bc631653049c20f490f73d739': {
    transform: {
      inputQuerySha256: 'cabeeee0ec266246d60ee9ceca2a77e8354067785fa40061cbf4d434aec8fe8a',
      wasmSha256: '175cdb40550b942c865322afa3a7ffd8cbef0f01d8e18dd5efa8738c6765ad78',
    },
    validation: {
      inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
      wasmSha256: '4bae948461efd4f3daaed8c29dead30b808dd50617752b8e891429eeb6b65d97',
    },
  },
  ec2dcfc3705a5641e91975152cbe4e542a9bcdbc: {
    transform: {
      inputQuerySha256: 'a8f7773d7d36eb9da82f00a779c66c5b671d738e39af9dcb0a731d59f1f645bb',
      wasmSha256: 'd60ea2e60d92df261fe68ec1710531ba5c4f46abfa88c841e4ba9c1f26a73859',
    },
    validation: {
      inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
      wasmSha256: '3a24cc73fba63d8f3d370297f271dc68d4812158ab2dd49caa78ecd5c25892bf',
    },
  },
  '34019d1b5a61d9e2c9344bba45c21f5510c5d131': {
    transform: {
      inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
      wasmSha256: '537854cac5f933e52ac5eeda66c2913eec387305083dcc4e9114f412d1642bec',
    },
    validation: {
      inputQuerySha256: 'a2adb4d16d6be035cec3bf3f3891274660210e3492093af13bff3ae3dd91f208',
      wasmSha256: '89df9ffa827a79a183ec8ac43921a6638e0bbe4c489eaef336b8bc14e595ab5b',
    },
  },
  aa356e16eaf871fa94bbf539a9838a3dc6dda9c2: {
    transform: {
      inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
      wasmSha256: 'eeae0ad1ca4929b8a19ce651f5799c1f330ce1bbd4992f6b7843a9edd9fe8b44',
    },
    validation: {
      inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5',
      wasmSha256: '3de5a3e6046d78837193bb0739579551baa62aed911dd108359fc9e6608ebb9c',
    },
  },
  '3c41ce4142d5ffd24acaaedb76a3ee6395d66e4d': {
    transform: {
      inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
      wasmSha256: 'eeae0ad1ca4929b8a19ce651f5799c1f330ce1bbd4992f6b7843a9edd9fe8b44',
    },
    validation: {
      inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5',
      wasmSha256: '4d04e8e565df16365c66cf564834be2c72207768705720c03017ee90d8f85497',
    },
  },
};

test('no profile signs header flags that its Function build refuses', () => {
  // Header flags 1 and then 3 (docs/architecture/CART-LINE-V3.md) came after these builds.
  const reads: Record<string, number> = {
    '75db1b4c': 0,
    '353d1b8e': 0,
    '4d16bfb6': 0,
    ec2dcfc3: 1,
    '34019d1b': 3,
    aa356e16: 3,
    '3c41ce41': 3,
  };
  for (const { name, functionsSourceCommit, maxLineFlags } of RUNTIME_RELEASE_PROFILES) {
    const highest = reads[functionsSourceCommit.slice(0, 8)];
    assert.ok(highest !== undefined, `${name}: add what its Function build reads`);
    assert.ok(maxLineFlags <= highest, name);
  }
});

test('every profile keeps the hashes its Function build was reviewed with', () => {
  for (const { name } of RUNTIME_RELEASE_PROFILES) {
    const { sourceCommit, transform, validation } = releaseProfile(name).functions;
    assert.deepEqual({ transform, validation }, RELEASED_FUNCTION_BUILDS[sourceCommit], name);
  }
});

test('a missing or unknown profile name is refused, never replaced by a default', () => {
  for (const name of [undefined, null, '', 'toString', 'm5-functions-9c2e56b42fbf', PRODUCTION.activeVersionRef]) {
    assert.throws(() => releaseProfile(name), /reviewed_release_profile_required/);
    assert.throws(() => resolveRuntimeReleaseProfile(name), /Reviewed runtime release profile required/);
  }
});

test('a Function build must name an accepted API version', () => {
  assert.deepEqual([...FUNCTION_API_VERSIONS], [...ACCEPTED_SHOPIFY_API_VERSIONS]);
  for (const apiVersion of FUNCTION_API_VERSIONS) assert.equal(functionApiVersion({ apiVersion }), apiVersion);
  assert.throws(() => functionApiVersion({ apiVersion: '2027-01' }));
  assert.throws(() => functionApiVersion({} as { apiVersion: string }));
});

test('the current Function build names the API version and input queries of its extensions', () => {
  const version = functionApiVersion(CURRENT_FUNCTION_BUILD);
  for (const [kind, query] of [
    ['transform', 'cart_transform_run'],
    ['validation', 'cart_validations_generate_run'],
  ] as const) {
    assert.match(
      read(`extensions/insignia-cart-${kind}/shopify.extension.toml`),
      new RegExp(`^api_version = "${version}"$`, 'm'),
      kind,
    );
    for (const schema of [`extensions/insignia-cart-${kind}`, `crates/cart-${kind}`])
      assert.match(read(`${schema}/schema.graphql`), new RegExp(`^# api_version: ${version}$`, 'm'), schema);
    assert.equal(
      CURRENT_FUNCTION_BUILD[kind].inputQuerySha256,
      createHash('sha256')
        .update(read(`extensions/insignia-cart-${kind}/src/${query}.graphql`))
        .digest('hex'),
      kind,
    );
  }
});

test('both apps declare the same scopes, so all profiles share one grant list', () => {
  const scopes = (config: string) =>
    read(config)
      .split('\n')
      .filter((line) => /^(scopes|optional_scopes) = /.test(line));
  // No optional scopes: the unused optional read_product_listings is no longer requested.
  assert.equal(scopes('shopify.app.staging.toml').length, 1);
  assert.deepEqual(scopes('shopify.app.staging.toml'), scopes('shopify.app.prod.toml'));
  // #962: the Storefront scope is not a profile grant; the collector treats it as optional.
  assert(!releaseProfile(PRODUCTION.name).grants.includes('unauthenticated_read_product_listings'));
});

test('each profile requires exactly the scopes its app TOML requests, as Shopify grants them', () => {
  const optionalGrant = (scope: string) => OPTIONAL_GRANTS.includes(scope);
  for (const runtime of RUNTIME_RELEASE_PROFILES) {
    const config = runtime.app === SHOPIFY_APPS.production ? 'shopify.app.prod.toml' : 'shopify.app.staging.toml';
    const toml = read(config);
    const required = toml.match(/^scopes = "([^"]+)"$/m)?.[1]?.split(',') ?? [];
    const optional = [...(toml.match(/^optional_scopes = \[([^\]]*)\]$/m)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(
      (match) => match[1] ?? '',
    );
    assert.ok(required.length > 0, config);
    // A granted write_ scope brings its read_ scope, and the store's access scope list names both.
    const granted = new Set(
      required.flatMap((scope) => (scope.startsWith('write_') ? [scope, `read_${scope.slice(6)}`] : [scope])),
    );
    const { grants } = releaseProfile(runtime.name);
    // A fresh install passes the collector, and the collector demands nothing the app does not request.
    assert.deepEqual(
      [...granted].filter((scope) => !optionalGrant(scope)).sort(),
      grants.filter((scope) => !optionalGrant(scope)).sort(),
      `${runtime.name}: ${config}`,
    );
    for (const scope of grants.filter(optionalGrant))
      assert.ok(granted.has(scope) || optional.includes(scope), `${runtime.name}: ${scope} is not requested`);
    for (const scope of optional)
      assert.ok(optionalGrant(scope), `${config}: optional ${scope} must be an optional grant`);
  }
});

for (const runtime of RUNTIME_RELEASE_PROFILES) {
  const { name, activeVersionRef: versionId, app } = runtime;
  const other = app === SHOPIFY_APPS.production ? SHOPIFY_APPS.staging : SHOPIFY_APPS.production;

  test(`${name}: the verifier compares a store with the version, app and Function build the runtime names`, () => {
    const profile = releaseProfile(name);
    // No app-wide version inventory, version tag or module baseline: those were App Management reads.
    assert.deepEqual(Object.keys(profile).sort(), ['app', 'functions', 'grants', 'versionId']);
    assert.equal(profile.versionId, versionId);
    assert.equal(profile.app, app);
    assert.equal(profile.functions.sourceCommit, runtime.functionsSourceCommit);
    const { transform, validation } = profile.functions.targetModules;
    assert.notEqual(transform.moduleId, validation.moduleId);
    assert.deepEqual([transform.target, transform.export], ['cart.transform.run', 'cart_transform_run']);
    assert.deepEqual(
      [validation.target, validation.export],
      ['cart.validations.generate.run', 'cart_validations_generate_run'],
    );
  });

  test(`${name}: the verifier refuses to start for a deployment whose named app is not the profile app`, () => {
    const profile = releaseProfile(name);
    const own = { SHOPIFY_CLIENT_ID: app.appClientId, INSIGNIA_SHOPIFY_APP_ID: app.appId };
    assertProfileAppIdentity(profile, own);
    // The packaged verifier receives neither variable today; the profile alone names the app.
    assertProfileAppIdentity(profile, {});
    for (const env of [
      { ...own, SHOPIFY_CLIENT_ID: other.appClientId },
      { ...own, INSIGNIA_SHOPIFY_APP_ID: other.appId },
      { SHOPIFY_CLIENT_ID: other.appClientId },
      { INSIGNIA_SHOPIFY_APP_ID: '' },
    ])
      assert.throws(() => assertProfileAppIdentity(profile, env), /release_profile_app_mismatch/);
  });

  test(`${name}: append binds the store observation to the profile app, version label and Function build`, async () => {
    const time = Date.parse('2026-10-11T12:00:00.000Z');
    const f = await fixture({ time, profile: runtime });
    try {
      const binding = await f.ports.readTenant();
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
      const { functions } = releaseProfile(name);
      const qualified = qualifyReleaseAppendInput(input, time, name);
      assert.equal(qualified.expected.appVersionRef, versionId);
      assert.equal(qualified.record.activeAppVersionRef, versionId);
      assert.equal(qualified.expected.sourceCommit, functions.sourceCommit);
      assert.equal(qualified.record.attestation.evidenceKind, 'RELEASE_BOUND');
      assert.equal(qualified.observations.expiresAt, new Date(time + 30_000).toISOString());
      // Live Admin returns no input query (observation v2): the record still names the profile's targets.
      const modern = structuredClone(input);
      modern.readiness.functions.observation.schemaVersion = 2;
      modern.readiness.functions.observation.transform.inputQuerySha256 = null;
      modern.readiness.functions.observation.validation.inputQuerySha256 = null;
      const v2 = qualifyReleaseAppendInput(modern, time, name).expected;
      assert.equal(v2.schemaVersion, 2);
      assert.deepEqual(v2.schemaVersion === 2 && v2.targetModules, functions.targetModules);
      for (const kind of ['transform', 'validation'] as const) {
        assert.equal(v2[kind].wasmSha256, functions[kind].wasmSha256);
        assert.equal(v2[kind].inputQuerySha256, functions[kind].inputQuerySha256);
        // A Function still at another API version, or with another query, is not this release.
        const otherApi = structuredClone(modern);
        otherApi.readiness.functions.observation[kind].apiVersion = '2026-07';
        assert.throws(() => qualifyReleaseAppendInput(otherApi, time, name));
        const otherQuery = structuredClone(input);
        otherQuery.readiness.functions.observation[kind].inputQuerySha256 = 'f'.repeat(64);
        assert.throws(() => qualifyReleaseAppendInput(otherQuery, time, name));
      }
      const otherApp = structuredClone(input);
      otherApp.readiness.functions.observation.appClientId = other.appClientId;
      assert.throws(() => qualifyReleaseAppendInput(otherApp, time, name));
      const stale = structuredClone(input);
      stale.readiness.functions.observation.observedAt = new Date(time - 30_000).toISOString();
      assert.throws(() => qualifyReleaseAppendInput(stale, time, name));
      // An app-wide observation is no longer part of the input.
      assert.throws(() => qualifyReleaseAppendInput({ ...input, activeObservation: {} }, time, name));
      assert.throws(() => qualifyReleaseAppendInput(input, time, 'arbitrary'));
    } finally {
      await f.close();
    }
  });

  test(`${name}: the collector verifies the store installation and its scopes before its one append`, async () => {
    const granted = releaseProfile(name).grants;
    const without = (grant: string) => granted.filter((value) => value !== grant);
    const optional = 'read_all_orders';
    for (const [state, grants, ok] of [
      ['exact', [...granted], true],
      ['with an older optional grant', [...granted, optional], true],
      // The app no longer requests these; a store that granted one earlier still verifies.
      ['still holding read_product_listings', [...granted, 'read_product_listings'], true],
      ['still holding read_markets', [...granted, 'read_markets'], true],
      // #962: a store whose staff accepted the Storefront scope keeps verifying, as does one that has not yet.
      ['with the Storefront grant', [...granted, 'unauthenticated_read_product_listings'], true],
      ['widened', [...granted, 'write_orders'], false],
      ...without(optional).map((grant) => [`without ${grant}`, without(grant), false] as const),
    ] as const) {
      const f = await fixture({ recordId: randomUUID(), profile: runtime });
      const installation = f.ports.readInstallation;
      f.ports.readInstallation = async () => ({ ...(await installation()), grants: [...grants] });
      try {
        const result = await collectFreshTrustedRelease(f.config, f.ports, name);
        assert.equal(
          result.classification,
          ok ? 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' : 'TRUSTED_RELEASE_COLLECT_STOPPED',
          state,
        );
        assert.equal(f.appends, ok ? 1 : 0, state);
      } finally {
        await f.close();
      }
    }
  });

  test(`${name}: the private Unix receiver accepts only its reviewed target and exact current generation`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'm8-private-release-'));
    const socket = join(directory, 'collector.sock');
    const binding = {
      shopId: 'synthetic-tenant',
      installationGeneration: '1',
      appClientId: app.appClientId,
      authorizationGeneration: '22222222-2222-4222-8222-222222222222',
      authorizationEpoch: 0,
      externalInstallationId: 'gid://shopify/AppInstallation/321',
    };
    let calls = 0;
    const server = createReleaseVerificationServer({
      profileName: name,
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
          recordId: text(object(input).requestId),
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
      for (const { activeVersionRef } of RUNTIME_RELEASE_PROFILES.filter((entry) => entry.name !== name))
        await assert.rejects(
          createReleaseVerificationClient(socket, activeVersionRef).collect({
            ...request,
            expectedActiveAppVersionRef: activeVersionRef,
          }),
        );
      for (const changed of [{ authorizationEpoch: 1 }, { appClientId: other.appClientId }])
        await assert.rejects(
          createReleaseVerificationClient(socket, versionId).collect({
            ...request,
            binding: { ...binding, ...changed },
          }),
        );
      assert.equal(calls, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
