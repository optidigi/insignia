import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PRODUCTION, STAGING } from './profile-fixture.mts';
import { checkPromotion, IMAGES, parseLedger, parseQueueVersion, readRegistry } from './promote-check.mts';

const commit = 'a'.repeat(40);
const digest = (name: string) => `sha256:${createHash('sha256').update(name).digest('hex')}`;
const allImages = () => new Map(IMAGES.map((name) => [name, digest(name)] as const));
const input = () => ({
  commit,
  migrations: ['20261208000100_a.sql', '20261208000200_b.sql'],
  ledger: ['20261208000100', '20261208000200'],
  queueVersion: 49,
  releaseProfile: PRODUCTION.name,
  images: allImages(),
});

test('a consistent promotion passes and prints the exact pins to set', () => {
  const result = checkPromotion(input());
  assert.deepEqual(
    result.checks.filter((check) => !check.ok),
    [],
  );
  assert.deepEqual(result.pins, [
    `WEB_IMAGE=ghcr.io/optidigi/insignia-web@${digest('web')}`,
    `WORKER_IMAGE=ghcr.io/optidigi/insignia-worker@${digest('worker')}`,
    `SIGNER_IMAGE=ghcr.io/optidigi/insignia-worker@${digest('worker')}`,
    `HEARTBEAT_IMAGE=ghcr.io/optidigi/insignia-heartbeat@${digest('heartbeat')}`,
    `INSPECTOR_IMAGE=ghcr.io/optidigi/insignia-inspector-host@${digest('inspector-host')}`,
    `INSIGNIA_RELEASE_PROFILE=${PRODUCTION.name}`,
    `# apps/insignia-site/prod.env: IMAGE=ghcr.io/optidigi/insignia-site@${digest('site')}`,
  ]);
});

test('a different queue schema blocks promotion even when all other checks pass', () => {
  for (const queueVersion of [47, 48, 50]) {
    const result = checkPromotion({ ...input(), queueVersion });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok).map((check) => check.label),
      ['production queue schema'],
    );
    assert.equal(result.pins, undefined);
  }
});

test('promotion requires exactly one version from PostgreSQL', () => {
  for (const output of ['49', '49\n', '49\r\n']) assert.equal(parseQueueVersion(output), 49);
  for (const output of ['', '\n', '48\n49\n', '49\n\n', '49\n(1 row)\n', '0', '-1', '4.9', ' 49 ', '2147483648\n'])
    assert.throws(() => parseQueueVersion(output), /Expected one queue version/);
});

test('every mismatch is listed and no pins are printed', () => {
  const images = allImages();
  images.delete('heartbeat');
  const result = checkPromotion({
    ...input(),
    // One migration not applied yet, one applied that this commit does not know.
    ledger: ['20261208000100', '20990101000000'],
    queueVersion: 48,
    // A staging profile can never be promoted to production.
    releaseProfile: STAGING.name,
    images,
  });
  assert.equal(result.pins, undefined);
  assert.deepEqual(
    result.checks.filter((check) => !check.ok).map((check) => [check.label, check.details]),
    [
      [`images sha-${commit}`, [`insignia-heartbeat:sha-${commit} not found`]],
      [
        'production ledger',
        ['not applied (apply in this order): 20261208000200_b.sql', 'applied but not in this commit: 20990101000000'],
      ],
      ['production queue schema', ['production has 48, this commit requires 49']],
      ['release profile', [`${STAGING.name} belongs to the staging app, not production`]],
    ],
  );
});

test('an unknown profile fails', () => {
  const unknown = checkPromotion({ ...input(), releaseProfile: 'no-such-profile' });
  assert.deepEqual(
    unknown.checks.filter((check) => !check.ok).map((check) => check.label),
    ['release profile'],
  );
});

test('the ledger is the plain output of the documented read-only query', () => {
  assert.deepEqual(parseLedger('20261208000100\n20261208000200\n\n'), ['20261208000100', '20261208000200']);
  assert.throws(() => parseLedger(' version \n---------\n 20261208000100\n(1 row)\n'), /psql -At/);
});

test('the registry reader returns manifest digests with GET requests only', async () => {
  const manifest = JSON.stringify({ schemaVersion: 2, layers: [] });
  const methods = new Set<string>();
  const registry = readRegistry({
    fetch: async (url, init) => {
      methods.add(init?.method ?? 'GET');
      if (String(url).startsWith('https://ghcr.io/token?')) return Response.json({ token: 'pull-token' });
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer pull-token');
      return String(url) === `https://ghcr.io/v2/optidigi/insignia-worker/manifests/sha-${commit}`
        ? new Response(manifest)
        : new Response('', { status: 404 });
    },
  });
  assert.equal(await registry.manifestDigest('worker', `sha-${commit}`), digest(manifest));
  assert.equal(await registry.manifestDigest('web', `sha-${commit}`), undefined);
  assert.deepEqual([...methods], ['GET']);
});
