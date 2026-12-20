import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import tar from 'tar-stream';
import { PRODUCTION, STAGING } from './profile-fixture.mts';
import { checkPromotion, IMAGES, parseLedger, parseQueueVersion, readRegistry } from './promote-check.mts';

const commit = 'a'.repeat(40);
const digest = (name: string) => `sha256:${createHash('sha256').update(name).digest('hex')}`;
const allImages = () => new Map(IMAGES.map((name) => [name, digest(name)] as const));
const eur = (activeVersionRef: string, functionsSourceCommit: string) =>
  JSON.stringify({
    version: 'eur-qualification-v2',
    activeVersionRef,
    functionsSourceCommit,
    countries: ['NL'],
    qualifiedAt: '2026-12-01T10:00:00Z',
    evidenceRef: 'synthetic-eur-checkout',
  });
const goodEur = eur(PRODUCTION.activeVersionRef, PRODUCTION.functionsSourceCommit);
const input = () => ({
  commit,
  migrations: ['20261208000100_a.sql', '20261208000200_b.sql'],
  ledger: ['20261208000100', '20261208000200'],
  queueVersion: 49,
  releaseProfile: PRODUCTION.name,
  eurQualification: goodEur,
  images: allImages(),
  verifierManifestSha256: 'b'.repeat(64),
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
    `VERIFIER_IMAGE=ghcr.io/optidigi/insignia-verifier@${digest('verifier')}`,
    `VERIFIER_MANIFEST_SHA256=${'b'.repeat(64)}`,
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
    eurQualification: eur('1', 'a'.repeat(40)),
    images,
    verifierManifestSha256: undefined,
  });
  assert.equal(result.pins, undefined);
  assert.deepEqual(
    result.checks.filter((check) => !check.ok).map((check) => [check.label, check.details]),
    [
      [`images sha-${commit}`, [`insignia-heartbeat:sha-${commit} not found`]],
      ['verifier manifest', ['could not read /srv/insignia/verifier/manifest.json from the verifier image']],
      [
        'production ledger',
        ['not applied (apply in this order): 20261208000200_b.sql', 'applied but not in this commit: 20990101000000'],
      ],
      ['production queue schema', ['production has 48, this commit requires 49']],
      ['release profile', [`${STAGING.name} belongs to the staging app, not production`]],
      [
        'EUR qualification',
        [
          `activeVersionRef 1, profile expects ${STAGING.activeVersionRef}`,
          `functionsSourceCommit ${'a'.repeat(40)}, profile expects ${STAGING.functionsSourceCommit}`,
        ],
      ],
    ],
  );
});

test('unknown profiles and EUR values web would refuse fail; an explicitly empty EUR value means EUR is off', () => {
  // Right release, but incomplete: web's startup parser refuses it, so production web would not start.
  const incomplete = checkPromotion({
    ...input(),
    eurQualification: JSON.stringify({
      version: 'eur-qualification-v2',
      activeVersionRef: PRODUCTION.activeVersionRef,
      functionsSourceCommit: PRODUCTION.functionsSourceCommit,
    }),
  });
  assert.deepEqual(
    incomplete.checks.filter((check) => !check.ok).map((check) => check.details),
    [['not a valid EUR qualification value (web would refuse to start)']],
  );
  assert.equal(incomplete.pins, undefined);
  const unknown = checkPromotion({ ...input(), releaseProfile: 'no-such-profile', eurQualification: '{' });
  assert.deepEqual(
    unknown.checks.filter((check) => !check.ok).map((check) => check.label),
    ['release profile', 'EUR qualification'],
  );
  const off = checkPromotion({ ...input(), eurQualification: '' });
  assert.deepEqual(
    off.checks.find((check) => check.label === 'EUR qualification'),
    { label: 'EUR qualification', ok: true, details: ['empty: EUR is disabled'] },
  );
});

test('the ledger is the plain output of the documented read-only query', () => {
  assert.deepEqual(parseLedger('20261208000100\n20261208000200\n\n'), ['20261208000100', '20261208000200']);
  assert.throws(() => parseLedger(' version \n---------\n 20261208000100\n(1 row)\n'), /psql -At/);
});

test('the registry reader returns manifest digests and derives a file hash from the newest layer holding it', async () => {
  const layer = async (files: Record<string, string>) => {
    const pack = tar.pack();
    for (const [name, body] of Object.entries(files)) pack.entry({ name }, body);
    pack.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of pack) chunks.push(chunk as Buffer);
    return gzipSync(Buffer.concat(chunks));
  };
  const blobs = new Map<string, Buffer>();
  const blob = (bytes: Buffer) => {
    const id = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    blobs.set(id, bytes);
    return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: id, size: bytes.length };
  };
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      layers: [
        blob(await layer({ 'srv/insignia/verifier/manifest.json': 'old' })),
        blob(await layer({ 'srv/insignia/verifier/manifest.json': 'current', 'srv/other': 'x' })),
        blob(await layer({ 'srv/insignia/verifier/bin/node': 'binary' })),
      ],
    }),
  );
  const requests: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    requests.push(`${init?.method ?? 'GET'} ${href}`);
    if (href.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'pull-token' });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer pull-token');
    if (href === `https://ghcr.io/v2/optidigi/insignia-verifier/manifests/sha-${commit}`)
      return new Response(new Uint8Array(manifest));
    if (href.includes('/manifests/')) return new Response('', { status: 404 });
    const bytes = blobs.get(href.split('/blobs/')[1] ?? '');
    return bytes ? new Response(new Uint8Array(bytes)) : new Response('', { status: 404 });
  };
  const registry = readRegistry({ fetch });
  assert.equal(
    await registry.manifestDigest('verifier', `sha-${commit}`),
    `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
  );
  assert.equal(await registry.manifestDigest('web', `sha-${commit}`), undefined);
  assert.equal(
    await registry.fileSha256('verifier', `sha-${commit}`, '/srv/insignia/verifier/manifest.json'),
    createHash('sha256').update('current').digest('hex'),
  );
  assert.equal(await registry.fileSha256('verifier', `sha-${commit}`, '/srv/missing'), undefined);
  // Read-only: GET requests only.
  assert.deepEqual(
    requests.filter((request) => !request.startsWith('GET ')),
    [],
  );
});
