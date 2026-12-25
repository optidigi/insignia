import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { array, object, required, text as stringValue } from './validation.mts';

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const layerTar = 'application/vnd.oci.image.layer.v1.tar';
const layerGzip = `${layerTar}+gzip`;
const jsonLimit = 1024 * 1024;
const decodedLayerLimit = 2 * 1024 * 1024 * 1024;
const text = (bytes: Buffer) => bytes.toString('utf8').replace(/\0.*$/s, '');
const octal = (bytes: Buffer) => {
  const value = text(bytes).trim();
  assert.match(value, /^[0-7]+$/);
  const number = Number.parseInt(value, 8);
  assert.ok(Number.isSafeInteger(number) && number >= 0);
  return number;
};

/** Reads, never extracts. No tag supplies identity. */
export interface ImageReceipt {
  imageId: string;
  sha256: string;
  sizeBytes: number;
}
export interface ImageEntry {
  size: number;
  digest: string;
  bytes: Buffer | null;
}
export async function qualifyImageArchive({ archive, receipt }: { archive: string; receipt: ImageReceipt }) {
  assert.match(receipt.imageId, digestPattern);
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(receipt.sizeBytes) && receipt.sizeBytes > 0);
  const handle = await open(archive, 'r');
  const archiveHash = createHash('sha256');
  let offset = 0;
  const entries = new Map<string, ImageEntry>();
  const memberOffsets = new Map<string, number>();
  try {
    const initial = await handle.stat();
    assert.equal(initial.size, receipt.sizeBytes, 'qualified archive size');
    const read = async (length: number) => {
      const bytes = Buffer.alloc(length);
      let received = 0;
      while (received < length) {
        const result = await handle.read(bytes, received, length - received, offset + received);
        assert.ok(result.bytesRead > 0, 'truncated archive');
        received += result.bytesRead;
      }
      offset += length;
      archiveHash.update(bytes);
      return bytes;
    };
    let ended = false;
    while (offset < initial.size) {
      const header = await read(512);
      if (header.every((byte) => byte === 0)) {
        ended = true;
        while (offset < initial.size)
          assert.ok(
            (await read(Math.min(65536, initial.size - offset))).every((byte) => byte === 0),
            'nonzero tar trailer',
          );
        break;
      }
      const checksum = octal(header.subarray(148, 156));
      const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
      assert.equal(sum, checksum, 'tar header checksum');
      const name = [text(header.subarray(345, 500)), text(header.subarray(0, 100))].filter(Boolean).join('/');
      assert.ok(
        name && !name.startsWith('/') && !name.split('/').some((part) => part === '..' || part === '.'),
        'unsafe archive member',
      );
      assert.ok(!entries.has(name), 'duplicate archive member');
      const size = octal(header.subarray(124, 136));
      const type = header[156];
      assert.ok(type === 0 || type === 48 || type === 53, 'unsupported archive member type');
      if (type === 53) assert.equal(size, 0, 'directory has content');
      memberOffsets.set(name, offset);
      const hash = createHash('sha256');
      const chunks: Buffer[] = [];
      let remaining = size;
      while (remaining) {
        const bytes = await read(Math.min(65536, remaining));
        hash.update(bytes);
        if (size <= jsonLimit) chunks.push(bytes);
        remaining -= bytes.length;
      }
      if (size % 512) await read(512 - (size % 512));
      const entry = {
        size,
        digest: `sha256:${hash.digest('hex')}`,
        bytes: size <= jsonLimit ? Buffer.concat(chunks) : null,
      };
      if (type !== 53 && name.startsWith('blobs/sha256/'))
        assert.equal(entry.digest, `sha256:${name.slice('blobs/sha256/'.length)}`, 'blob content digest');
      entries.set(name, entry);
    }
    assert.ok(ended, 'missing tar termination');
    assert.equal(offset, initial.size);
    assert.equal(archiveHash.digest('hex'), receipt.sha256, 'qualified archive hash');
    const { qualified, gzipLayers } = inspectImageEntries({ entries, receipt });
    for (const { name, diffId } of gzipLayers) {
      const start = required(memberOffsets.get(name));
      const entry = required(entries.get(name));
      assert.ok(entry.size > 0, 'compressed layer must have content');
      const encoded = createHash('sha256');
      const decoded = createHash('sha256');
      let decodedBytes = 0;
      await pipeline(
        handle.createReadStream({ start, end: start + entry.size - 1, autoClose: false }),
        new Transform({
          transform(bytes: Buffer, _encoding, done) {
            encoded.update(bytes);
            done(null, bytes);
          },
        }),
        createGunzip(),
        new Writable({
          write(bytes: Buffer, _encoding, done) {
            decodedBytes += bytes.length;
            if (decodedBytes > decodedLayerLimit) {
              done(new Error('decoded image layer exceeds its byte limit'));
              return;
            }
            decoded.update(bytes);
            done();
          },
        }),
      );
      assert.equal(`sha256:${encoded.digest('hex')}`, entry.digest, 'compressed layer changed during qualification');
      assert.equal(`sha256:${decoded.digest('hex')}`, diffId, 'exact decoded RootFS linkage');
    }
    const final = await handle.stat();
    assert.equal(final.size, initial.size);
    assert.equal(final.mtimeMs, initial.mtimeMs);
    return qualified;
  } finally {
    await handle.close();
  }
}

export function qualifyImageEntries({ entries, receipt }: { entries: Map<string, ImageEntry>; receipt: ImageReceipt }) {
  const { qualified, gzipLayers } = inspectImageEntries({ entries, receipt });
  assert.equal(gzipLayers.length, 0, 'compressed layers require archive verification');
  return qualified;
}

function inspectImageEntries({ entries, receipt }: { entries: Map<string, ImageEntry>; receipt: ImageReceipt }) {
  const json = (name: string): unknown => {
    const entry = entries.get(name);
    assert.ok(entry?.bytes && entry.bytes.length <= jsonLimit, 'missing/oversized image JSON');
    assert.equal(
      entry.digest,
      `sha256:${createHash('sha256').update(entry.bytes).digest('hex')}`,
      'JSON content digest',
    );
    assert.equal(entry.size, entry.bytes.length);
    return JSON.parse(entry.bytes.toString('utf8'));
  };
  const blob = (value: unknown) => {
    const descriptor = object(value);
    const digest = stringValue(descriptor.digest);
    assert.match(digest, digestPattern);
    const name = `blobs/sha256/${digest.slice(7)}`;
    const entry = entries.get(name);
    assert.ok(entry, 'missing referenced blob');
    assert.equal(entry.digest, descriptor.digest);
    assert.equal(entry.size, descriptor.size);
    if (entry.bytes) {
      assert.equal(entry.bytes.length, descriptor.size);
      assert.equal(
        `sha256:${createHash('sha256').update(entry.bytes).digest('hex')}`,
        descriptor.digest,
        'referenced blob bytes',
      );
    }
    return name;
  };
  assert.deepEqual(json('oci-layout'), { imageLayoutVersion: '1.0.0' });
  const index = object(json('index.json'));
  assert.equal(index.schemaVersion, 2);
  assert.equal(array(index.manifests).length, 1, 'single exact image required');
  const descriptor = object(required(array(index.manifests)[0]));
  assert.equal(descriptor.mediaType, 'application/vnd.oci.image.manifest.v1+json');
  const manifest = object(json(blob(descriptor)));
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.mediaType, descriptor.mediaType);
  assert.equal(object(manifest.config).mediaType, 'application/vnd.oci.image.config.v1+json');
  const config = object(json(blob(manifest.config)));
  assert.ok(array(manifest.layers).length > 0);
  assert.equal(object(config.rootfs).type, 'layers');
  const diffIds = array(object(config.rootfs).diff_ids).map(stringValue);
  assert.equal(diffIds.length, array(manifest.layers).length, 'one RootFS diff ID per layer');
  const gzipLayers: Array<{ name: string; diffId: string }> = [];
  const layerNames = array(manifest.layers).map((value, index) => {
    const layer = object(value);
    assert.ok(layer.mediaType === layerTar || layer.mediaType === layerGzip, 'unsupported image layer format');
    const name = blob(layer);
    const diffId = required(diffIds[index]);
    assert.match(diffId, digestPattern);
    if (layer.mediaType === layerGzip) gzipLayers.push({ name, diffId });
    else assert.equal(diffId, layer.digest, 'exact uncompressed RootFS linkage');
    return name;
  });
  const classic = array(json('manifest.json'));
  assert.equal(classic.length, 1);
  assert.equal(object(required(classic[0])).Config, blob(manifest.config));
  assert.deepEqual(object(required(classic[0])).Layers, layerNames, 'classic and OCI layers must agree');
  // Classic Docker stores report the config digest, containerd the platform manifest digest.
  assert.ok(
    receipt.imageId === stringValue(object(manifest.config).digest) ||
      receipt.imageId === stringValue(descriptor.digest),
    'export receipt is exact configuration or manifest identity',
  );
  return {
    gzipLayers,
    qualified: {
      version: 1,
      archiveSha256: receipt.sha256,
      sizeBytes: receipt.sizeBytes,
      configId: stringValue(object(manifest.config).digest),
      manifestId: stringValue(descriptor.digest),
      config,
      layerIds: diffIds,
    },
  };
}

/** Both must be proven by this exact archive, never provided as arbitrary aliases. */
export function verifyNativeImageIdentity({
  qualified,
  image: imageInput,
}: {
  qualified: ReturnType<typeof qualifyImageEntries>;
  image: unknown;
}) {
  const image = object(imageInput);
  assert.equal(qualified.version, 1);
  assert.ok(
    image.Id === qualified.configId || image.Id === qualified.manifestId,
    'unknown native immutable image identity',
  );
  assert.equal(image.Architecture, qualified.config.architecture);
  assert.equal(image.Os, qualified.config.os);
  assert.equal(object(image.RootFS).Type, 'layers');
  assert.deepEqual(object(image.RootFS).Layers, qualified.layerIds);
  const expected = object(qualified.config.config);
  const empty = (value: unknown) =>
    value === undefined || value === null || (Array.isArray(value) && value.length === 0);
  for (const key of new Set([
    ...Object.keys(expected),
    'User',
    'Cmd',
    'Entrypoint',
    'Env',
    'WorkingDir',
    'Healthcheck',
    'Volumes',
    'ExposedPorts',
    'StopSignal',
    'Shell',
    'OnBuild',
  ])) {
    if (empty(expected[key]) && empty(object(image.Config)[key])) continue;
    assert.deepEqual(object(image.Config)[key], expected[key], `native image Config.${key}`);
  }
  return {
    nativeId: image.Id,
    configId: qualified.configId,
    manifestId: qualified.manifestId,
    archiveSha256: qualified.archiveSha256,
  };
}
