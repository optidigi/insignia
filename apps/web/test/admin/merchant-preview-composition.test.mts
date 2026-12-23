import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { MerchantPreviewRecord } from '@insignia/application';
import { createCatalogImageReader } from '@insignia/shopify';
import { createInspectionGate } from '../../src/server/admin/inspection-gate.ts';
import {
  createMerchantPublicationCapture,
  createMerchantPublicationPreviews,
} from '../../src/server/admin/merchant-previews.ts';
import { adminActor, required, unexpected } from './support/fixtures.mts';

const actor = adminActor({
  tenantShopId: 'preview-tenant',
  installationGeneration: '1',
  canRead: true,
  canEdit: true,
  expiresAtMs: Date.now() + 3600000,
});
const image = { revisionId: 'product_42', width: 10, height: 20 };
const request = {
  productId: 'gid://shopify/Product/42',
  configId: 'cfg',
  draftVersion: '2',
  idempotencyKey: 'publish-one',
  draft: {
    version: 'm5-merchant-draft-v1' as const,
    mode: 'optional' as const,
    shopCurrency: 'USD',
    methods: [],
    placements: [],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      views: [
        { image, variantImages: [{ variantId: '7', image: { ...image, revisionId: 'variant_7' } }] },
        { image, variantImages: [] },
      ],
    },
  },
};
const source = Buffer.from('<svg width="10" height="20"/>');
const preview = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function fixture() {
  const rows = new Map<string, MerchantPreviewRecord>();
  const objects = new Map<string, Buffer>();
  let reads = 0;
  let inspections = 0;
  const input: Parameters<typeof createMerchantPublicationCapture>[0] = {
    store: {
      getUploads: unexpected,
      getForRevision: unexpected,
      selectCleanup: unexpected,
      markDeleting: unexpected,
      readDeleting: unexpected,
      finishDeleting: unexpected,
      get: async (_scope, id) => rows.get(id) ?? null,
      prepare: async (_scope, row) => {
        rows.set(row.assetId, row);
        return row;
      },
      beginCapture: async (_scope, id, claimId) => {
        const row = required(rows.get(id));
        row.state = 'WRITING';
        row.claimId = claimId;
        return true;
      },
      finishCapture: async (_scope, id) => {
        const row = required(rows.get(id));
        row.state = 'USABLE';
        row.claimId = null;
        return row;
      },
    },
    storage: async () => ({
      presignUpload: unexpected,
      presignRead: unexpected,
      putImmutable: async ({ key, bytes }) => {
        objects.set(key, Buffer.from(bytes));
      },
      read: async () => {
        throw Error('not used');
      },
      remove: async () => {
        throw Error('not used');
      },
    }),
    current: async () => {},
    readProduct: async (_actor, productId) => ({
      id: productId,
      title: 'Synthetic',
      status: 'ACTIVE',
      image: null,
      variants: [],
      variantsTruncated: false,
    }),
    readImage: async () => {
      reads++;
      return source;
    },
    inspect: async () => {
      inspections++;
      return {
        version: 'm6-inspection-v1',
        mimeType: 'image/svg+xml',
        width: 10,
        height: 20,
        originalSha256: digest(source),
        preview,
        previewMimeType: 'image/png',
      };
    },
    // #656 O3: the decoder is free in these tests, unless a test says otherwise.
    inspectAhead: (bytes) => input.inspect(bytes),
  };
  return {
    input,
    rows,
    objects,
    get reads() {
      return reads;
    },
    get inspections() {
      return inspections;
    },
  };
}
test('publication captures each selected image once and reuses frozen assets for the exact command', async () => {
  const f = fixture();
  const capture = createMerchantPublicationCapture(f.input);
  const first = await capture(actor, request);
  assert.equal(first.length, 2);
  assert.equal(f.objects.size, 4);
  assert.equal(f.reads, 2);
  assert.deepEqual(await createMerchantPublicationCapture(f.input)(actor, request), first);
  assert.equal(f.inspections, 2);
  assert.match(required(first[0]).assetId, /^[a-f0-9-]{36}$/);
});

test('missing images stay unavailable; dimension changes reject before storing an asset', async () => {
  const missing = fixture();
  missing.input.readImage = async () => null;
  assert.deepEqual(await createMerchantPublicationCapture(missing.input)(actor, request), []);
  assert.equal(missing.rows.size, 0);
  assert.equal(missing.objects.size, 0);
  const changed = fixture();
  const inspect = changed.input.inspect;
  changed.input.inspect = async (bytes) => ({ ...(await inspect(bytes)), width: 11 });
  await assert.rejects(createMerchantPublicationCapture(changed.input)(actor, request), /dimensions changed/);
  assert.equal(changed.rows.size, 0);
  assert.equal(changed.objects.size, 0);
});

test('lost storage acknowledgement preserves the same unresolved command asset without repeating writes', async () => {
  const f = fixture();
  let writes = 0;
  f.input.storage = async () => ({
    presignUpload: unexpected,
    presignRead: unexpected,
    read: unexpected,
    remove: unexpected,
    putImmutable: async () => {
      writes++;
      throw Error('acknowledgement lost');
    },
  });
  const capture = createMerchantPublicationCapture(f.input);
  await assert.rejects(capture(actor, request));
  assert.equal(required([...f.rows.values()][0]).state, 'WRITING');
  await assert.rejects(createMerchantPublicationCapture(f.input)(actor, request), { code: 'UNRESOLVED' });
  assert.equal(writes, 2, 'both independent in-flight captures settle once; retry dispatches no writes');
});

test('authorization changes and conflicting geometry never dispatch capture writes', async () => {
  const f = fixture();
  await assert.rejects(
    createMerchantPublicationCapture(f.input)({ ...actor, canEdit: false }, request),
    /authorization/,
  );
  const conflict = structuredClone(request);
  required(conflict.draft.geometry.views[1]).image = { ...required(conflict.draft.geometry.views[1]).image, width: 11 };
  await assert.rejects(createMerchantPublicationCapture(f.input)(actor, conflict), /dimensions conflict/);
  const read = f.input.readImage;
  f.input.readImage = async (...args) => {
    const bytes = await read(...args);
    f.input.current = async () => {
      throw Error('generation changed');
    };
    return bytes;
  };
  await assert.rejects(createMerchantPublicationCapture(f.input)(actor, request), /generation changed/);
  assert.equal(f.rows.size, 0);
  assert.equal(f.objects.size, 0);
});

test('gallery publication captures only authenticated product-owned gallery bytes and rejects forged image references', async () => {
  const f = fixture();
  const owned = {
    id: request.productId,
    title: 'Synthetic',
    status: 'ACTIVE' as const,
    image: null,
    variants: [],
    variantsTruncated: false,
    images: [
      {
        revisionId: 'image_12',
        image: { url: 'https://cdn.shopify.com/gallery.svg', alt: null, width: 10, height: 20 },
      },
    ],
  };
  const reader = createCatalogImageReader({
    lookup: async () => [{ address: '104.16.1.1', family: 4 }],
    request: (_url, _options, callback) => {
      const pending = new EventEmitter() as ClientRequest;
      pending.end = () => {
        const response = Readable.from([source]) as IncomingMessage;
        response.statusCode = 200;
        response.headers = { 'content-type': 'image/svg+xml', 'content-length': String(source.length) };
        Object.defineProperty(response, 'complete', { value: true });
        callback(response);
        return pending;
      };
      return pending;
    },
  });
  f.input.readProduct = async () => owned;
  f.input.readImage = async (product, revisionId) => (await reader.read(product, revisionId))?.bytes ?? null;
  const gallery = {
    ...request,
    draft: {
      ...request.draft,
      geometry: { views: [{ image: { ...image, revisionId: 'image_12' }, variantImages: [] }] },
    },
  };
  const captured = await createMerchantPublicationCapture(f.input)(actor, gallery);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.imageRevisionId, 'image_12');
  assert.equal(f.objects.size, 2);
  const forged = {
    ...gallery,
    draft: {
      ...gallery.draft,
      geometry: { views: [{ image: { ...image, revisionId: 'image_13' }, variantImages: [] }] },
    },
  };
  await assert.rejects(createMerchantPublicationCapture(f.input)(actor, forged), /INVALID_REFERENCE/);
  assert.equal(f.objects.size, 2);
});

test('rich products capture a bounded group of independent photos together and retain deterministic ordering', async () => {
  const f = fixture();
  const gates = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  let inspecting = 0,
    maxInspecting = 0;
  const inspect = f.input.inspect;
  f.input.inspect = async (bytes) => {
    inspecting++;
    maxInspecting = Math.max(maxInspecting, inspecting);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      return await inspect(bytes);
    } finally {
      inspecting--;
    }
  };
  f.input.readImage = async () => {
    if (++reads === 3) started.resolve();
    await gates.promise;
    return source;
  };
  const rich = {
    ...request,
    draft: {
      ...request.draft,
      geometry: {
        views: Array.from({ length: 7 }, (_, i) => ({
          image: { ...image, revisionId: `image_${i + 1}` },
          variantImages: [],
        })),
      },
    },
  };
  const pending = createMerchantPublicationCapture(f.input)(actor, rich);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      started.promise,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(Error('Independent photo reads remained serial')), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(reads, 3);
  gates.resolve();
  const bindings = await pending;
  assert.deepEqual(
    bindings.map((binding) => binding.imageRevisionId),
    Array.from({ length: 7 }, (_, i) => `image_${i + 1}`),
  );
  assert.equal(f.inspections, 7);
  assert.equal(maxInspecting, 1, 'the native private host has one inspection slot');
  assert.deepEqual(await createMerchantPublicationCapture(f.input)(actor, rich), bindings);
  assert.equal(reads, 7);
});

test('a failed photo group drains started captures and never starts the next group', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  f.input.readImage = async (_product, id) => {
    reads++;
    if (reads === 3) started.resolve();
    if (id === 'image_1') throw Error('photo unavailable');
    await gate.promise;
    return source;
  };
  const rich = {
    ...request,
    draft: {
      ...request.draft,
      geometry: {
        views: Array.from({ length: 7 }, (_, i) => ({
          image: { ...image, revisionId: `image_${i + 1}` },
          variantImages: [],
        })),
      },
    },
  };
  let settled = false;
  const captured = createMerchantPublicationCapture(f.input)(actor, rich).finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(captured, /photo unavailable/);
  await started.promise;
  assert.equal(settled, false, 'failure must not leave sibling captures running after returning');
  assert.equal(reads, 3);
  gate.resolve();
  await rejected;
  assert.equal(reads, 3);
  assert.equal(f.rows.size, 2);
  assert.ok([...f.rows.values()].every((row) => row.state === 'USABLE'));
});

const rich = (count: number) => ({
  ...request,
  draft: {
    ...request.draft,
    geometry: {
      views: Array.from({ length: count }, (_, i) => ({
        image: { ...image, revisionId: `image_${i + 1}` },
        variantImages: [],
      })),
    },
  },
});

test('#656 O3: previews read ahead are only read: no row, claim or object, and capture reads none again', async () => {
  const f = fixture();
  let writes = 0;
  const store = f.input.store;
  f.input.store = {
    ...store,
    prepare: async (...args) => {
      writes++;
      return store.prepare(...args);
    },
    beginCapture: async (...args) => {
      writes++;
      return store.beginCapture(...args);
    },
  };
  const previews = createMerchantPublicationPreviews(f.input);
  const sources = previews.prefetch(actor, request);
  await sources.settled;
  assert.equal(sources.held(), 2);
  assert.equal(writes, 0);
  assert.equal(f.rows.size, 0);
  assert.equal(f.objects.size, 0);
  assert.equal(f.reads, 2);
  assert.equal(f.inspections, 2);
  const captured = await previews.capture(actor, { ...request, sources });
  assert.equal(captured.length, 2);
  assert.equal(f.objects.size, 4);
  assert.equal(f.reads, 2, 'capture used the bytes read ahead');
  assert.equal(f.inspections, 2, 'and their inspections');
  assert.equal(sources.held(), 0, 'and holds none of them afterwards');
  // The same captured assets as a capture that read everything itself.
  const plain = fixture();
  assert.deepEqual(await createMerchantPublicationCapture(plain.input)(actor, request), captured);
});

test("#656 O3: the read-ahead holds at most capture's first group, each source until capture takes it", async () => {
  const f = fixture();
  const previews = createMerchantPublicationPreviews(f.input);
  const seven = rich(7);
  const sources = previews.prefetch(actor, seven);
  await sources.settled;
  assert.equal(f.reads, 3, 'only the first group is read');
  assert.equal(f.inspections, 3);
  assert.equal(sources.held(), 3);
  assert.ok(await sources.take('image_1'));
  assert.equal(sources.held(), 2, 'a source taken is forgotten');
  assert.equal(await sources.take('image_1'), null);
  assert.equal(await sources.take('image_4'), null, 'nothing past the first group');
  sources.discard();
  assert.equal(sources.held(), 0);
  assert.equal(await sources.take('image_2'), null);

  // Capture takes the first group and reads the rest itself; afterwards nothing is held.
  const again = fixture();
  const ahead = createMerchantPublicationPreviews(again.input);
  const read = ahead.prefetch(actor, seven);
  const bindings = await ahead.capture(actor, { ...seven, sources: read });
  assert.equal(bindings.length, 7);
  assert.equal(again.reads, 7);
  assert.equal(again.inspections, 7);
  assert.equal(read.held(), 0);

  // A capture that fails drops what it did not take.
  const failing = fixture();
  const failingPreviews = createMerchantPublicationPreviews(failing.input);
  const partial = failingPreviews.prefetch(actor, seven);
  await partial.settled;
  assert.equal(partial.held(), 3);
  failing.input.storage = async () => {
    throw Error('storage unavailable');
  };
  await assert.rejects(failingPreviews.capture(actor, { ...seven, sources: partial }), /storage unavailable/);
  assert.equal(partial.held(), 0);
});

test('#656 O3: an aborted read-ahead stops its image reads, inspects nothing and holds nothing', async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  f.input.readImage = async (_product, _id, signal) => {
    assert.ok(signal);
    signals.push(signal);
    started.resolve();
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted'))));
    return source;
  };
  const controller = new AbortController();
  const sources = createMerchantPublicationPreviews(f.input).prefetch(actor, { ...request, signal: controller.signal });
  await started.promise;
  controller.abort();
  await sources.settled;
  assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted));
  assert.equal(f.inspections, 0);
  assert.equal(sources.held(), 0);
  // Already aborted: nothing starts.
  const none = fixture();
  const aborted = createMerchantPublicationPreviews(none.input).prefetch(actor, {
    ...request,
    signal: AbortSignal.abort(),
  });
  await aborted.settled;
  assert.equal(none.reads, 0);
  assert.equal(aborted.held(), 0);
});

test('#656 O3: a resend whose preview rows are stored reads nothing ahead', async () => {
  const f = fixture();
  const previews = createMerchantPublicationPreviews(f.input);
  await previews.capture(actor, request);
  assert.equal(f.reads, 2);
  const sources = previews.prefetch(actor, request);
  await sources.settled;
  assert.equal(f.reads, 2, 'the stored rows need no source');
  assert.equal(f.inspections, 2);
  assert.equal(sources.held(), 0);
  // Another command's rows are its own: its previews are read ahead.
  const other = previews.prefetch(actor, { ...request, idempotencyKey: 'publish-two' });
  await other.settled;
  assert.equal(f.reads, 4);
});

test('#656 O3: capture ignores sources for another command or installation, and reads a failed one itself', async () => {
  for (const other of [
    { draftVersion: '3' },
    { installationGeneration: '2' },
    { configId: 'other' },
    { productId: 'gid://shopify/Product/43' },
    { idempotencyKey: 'publish-two' },
  ]) {
    const f = fixture();
    const previews = createMerchantPublicationPreviews(f.input);
    const read = previews.prefetch(actor, request);
    const sources = { ...read, ...other };
    await sources.settled;
    await previews.capture(actor, { ...request, sources });
    assert.equal(f.reads, 4, JSON.stringify(other));
    assert.equal(f.inspections, 4, JSON.stringify(other));
    assert.equal(read.held(), 0, `dropped: ${JSON.stringify(other)}`);
  }
  // A read ahead whose inspection disagrees with the draft is left out; capture reports it itself, as before.
  const changed = fixture();
  const inspect = changed.input.inspect;
  changed.input.inspect = async (bytes) => ({ ...(await inspect(bytes)), width: 11 });
  const previews = createMerchantPublicationPreviews(changed.input);
  const sources = previews.prefetch(actor, request);
  await sources.settled;
  assert.equal(sources.held(), 0);
  assert.equal(await sources.take('product_42'), null);
  await assert.rejects(previews.capture(actor, { ...request, sources }), /dimensions changed/);
  assert.equal(changed.rows.size, 0);
  assert.equal(changed.objects.size, 0);
});

test('#656 O3: a read-ahead inspection stands only for the bytes it inspected', async () => {
  const f = fixture();
  // This inspector reports the digest of whatever it is given, so the capture's own digest check passes for
  // any bytes that were really inspected.
  const inspected: string[] = [];
  f.input.inspect = async (bytes) => {
    inspected.push(digest(bytes));
    return {
      version: 'm6-inspection-v1',
      mimeType: 'image/svg+xml',
      width: 10,
      height: 20,
      originalSha256: digest(bytes),
      preview,
      previewMimeType: 'image/png',
    };
  };
  const previews = createMerchantPublicationPreviews(f.input);
  const read = previews.prefetch(actor, request);
  await read.settled;
  assert.equal(inspected.length, 2);
  // The sources hand over other bytes than the ones their inspection was made for.
  const swapped = Buffer.from('<svg width="10" height="20" />');
  const sources = {
    ...read,
    take: async (id: string) => {
      const value = await read.take(id);
      return value && { ...value, bytes: Uint8Array.from(swapped) };
    },
  };
  const captured = await previews.capture(actor, { ...request, sources });
  assert.equal(captured.length, 2);
  // Capture inspected the bytes it stores, instead of using an inspection of others.
  assert.deepEqual(inspected.slice(2), [digest(swapped), digest(swapped)]);
  assert.ok([...f.rows.values()].every((row) => row.manifest?.sha256 === digest(swapped)));
});

test('#656 O3: a read-ahead inspection never takes the decoder from another inspection', async () => {
  // The private host: one decoder, 503 (here: a throw) to a second caller.
  let active = 0;
  let busy = 0;
  const releases: (() => void)[] = [];
  const host = async (bytes: Uint8Array) => {
    if (active) {
      busy++;
      throw Error('Private inspection unavailable');
    }
    active++;
    await new Promise<void>((resolve) => releases.push(resolve));
    active--;
    return {
      version: 'm6-inspection-v1' as const,
      mimeType: 'image/svg+xml' as const,
      width: 10,
      height: 20,
      originalSha256: digest(bytes),
      preview,
      previewMimeType: 'image/png' as const,
    };
  };
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const gate = createInspectionGate(host);
  // Busy: a read-ahead inspection is a miss, never queued.
  const needed = gate.inspect(source);
  await tick();
  assert.equal(gate.inspectAhead(source), null);
  releases.shift()?.();
  await needed;
  // Free: it runs, and an inspection a request needs waits for it instead of finding the decoder busy.
  const ahead = gate.inspectAhead(source);
  assert.ok(ahead);
  await tick();
  const waiting = gate.inspect(source);
  await tick();
  assert.equal(gate.inspectAhead(source), null, 'a waiting inspection goes first');
  releases.shift()?.();
  await ahead;
  await tick();
  releases.shift()?.();
  await waiting;
  assert.equal(busy, 0);
});

test('only a product read ahead beside its own online exchange is marked so', async () => {
  const f = fixture();
  const reads: boolean[] = [];
  const { readProduct } = f.input;
  f.input.readProduct = (owner, productId, ahead) => {
    reads.push(ahead);
    return readProduct(owner, productId, ahead);
  };
  f.input.inspectAhead ??= f.input.inspect;
  const previews = createMerchantPublicationPreviews(f.input);
  await previews.prefetch(actor, request).settled;
  assert.deepEqual(reads, [true]);
  await previews.capture(actor, request);
  assert.deepEqual(reads, [true, false], 'capture reads for itself once the exchange has answered');
});
