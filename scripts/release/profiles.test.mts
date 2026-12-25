import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { ACCEPTED_SHOPIFY_API_VERSIONS } from '../../packages/application/src/shopify/api-version.ts';
import {
  REQUIRED_SCOPES,
  RUNTIME_RELEASE_PROFILES,
  resolveRuntimeReleaseProfile,
  SHOPIFY_APPS,
} from '../../packages/shopify/src/runtime-release-profile.ts';
import { CURRENT_FUNCTION_BUILD } from './profiles.mts';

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
    const profile = resolveRuntimeReleaseProfile(name);
    assert.equal(profile.activeVersionRef, binding.versionId, name);
    assert.equal(profile.app, staging ? SHOPIFY_APPS.staging : SHOPIFY_APPS.production, name);
    assert.equal(profile.functions.sourceCommit, binding.functionsSourceCommit, name);
    return name;
  });
  assert.deepEqual(registered.sort(), RUNTIME_RELEASE_PROFILES.map(({ name }) => name).sort());
  assert.equal(new Set(RUNTIME_RELEASE_PROFILES.map((entry) => entry.activeVersionRef)).size, registered.length);
});

test('no profile signs header flags that its Function build refuses', () => {
  // Older builds read no signed base price (docs/architecture/CART-LINE-V3.md), so no server can sign for them.
  const reads: Record<string, number> = { '34019d1b': 3, '3c41ce41': 3 };
  for (const { name, functions, maxLineFlags } of RUNTIME_RELEASE_PROFILES) {
    const highest = reads[functions.sourceCommit.slice(0, 8)];
    assert.ok(highest !== undefined, `${name}: add what its Function build reads`);
    assert.ok(maxLineFlags <= highest, name);
  }
});

test('the current Function build names the API version and input queries of its extensions', () => {
  const version = CURRENT_FUNCTION_BUILD.apiVersion;
  assert.ok(ACCEPTED_SHOPIFY_API_VERSIONS.includes(version));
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

test('both apps request every scope the store check requires, and the check no others', () => {
  for (const config of ['shopify.app.staging.toml', 'shopify.app.prod.toml']) {
    const toml = read(config);
    assert.doesNotMatch(toml, /^optional_scopes = /m, config);
    const requested = toml.match(/^scopes = "([^"]+)"$/m)?.[1]?.split(',') ?? [];
    // Nothing that signs, publishes or admits needs these two; every other one refuses a store that lacks it.
    const needed = requested.filter(
      (scope) => scope !== 'read_publications' && scope !== 'unauthenticated_read_product_listings',
    );
    assert.deepEqual(needed.sort(), [...REQUIRED_SCOPES].sort(), config);
  }
});
