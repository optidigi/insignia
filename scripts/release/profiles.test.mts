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
    // The test app's profile name has a `staging-` prefix, so it can never pass for production's.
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

test('no profile signs header flags or more lines than its Function build accepts', () => {
  // These builds read no signed base price, so no server can sign for them (CART-LINE-V3).
  const reads: Record<string, { flags: number; lines: number }> = {
    '3c41ce41': { flags: 3, lines: 32 },
    f1e6813c: { flags: 3, lines: 32 },
    '@FUNCTIONS_SOURCE_8@': { flags: 3, lines: 64 },
  };
  for (const { name, functions, maxLineFlags, maxLines } of RUNTIME_RELEASE_PROFILES) {
    const highest = reads[functions.sourceCommit.slice(0, 8)];
    assert.ok(highest !== undefined, `${name}: add what its Function build reads`);
    assert.ok(maxLineFlags <= highest.flags && maxLines <= highest.lines, name);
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
    assert.match(
      read(`extensions/insignia-cart-${kind}/schema.graphql`),
      new RegExp(`^# api_version: ${version}$`, 'm'),
      kind,
    );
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
    // Nothing that signs, publishes or admits needs this one.
    const needed = requested.filter((scope) => scope !== 'unauthenticated_read_product_listings');
    assert.deepEqual(needed.sort(), [...REQUIRED_SCOPES].sort(), config);
  }
});
