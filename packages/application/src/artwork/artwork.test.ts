import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { artworkManifest, artworkRow, artworkStorage, artworkStore } from '../../test/artwork-fixtures.js';
import { type ArtworkRecord, createArtworkService, createArtworkUsabilityPort } from './artwork.js';

function deferred() {
  let resolve: () => void = () => {
    throw new Error('Missing deferred');
  };
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('private artwork lifecycle at the application seam', () => {
  it('can include the same private raster preview in an opted-in guest status with one scoped read', async () => {
    const now = new Date('2026-10-12T12:00:00Z');
    const deadline = new Date('2026-10-12T12:01:00Z');
    const scope = {
      kind: 'guest' as const,
      shopId: 'shop',
      installationGeneration: '1',
      ownerHash: 'a'.repeat(64),
      authorityExpiresAt: deadline,
    };
    const row = artworkRow({ manifest: artworkManifest });
    const url = 'https://objects.example.test/private.png';
    let reads = 0;
    const service = createArtworkService({
      clock: () => now,
      store: artworkStore({
        get: async (requested, id) => {
          reads++;
          return requested.ownerHash === row.ownerHash && id === row.assetId ? row : null;
        },
      }),
      storage: artworkStorage({
        presignRead: async (request) => {
          expect(request).toEqual({ key: row.previewKey, expiresAt: deadline });
          return url;
        },
      }),
      inspect: async () => {
        throw new Error('Already inspected');
      },
    });

    const status = await service.status(scope, row.assetId, { includePreview: true });
    expect(reads).toBe(1);
    expect(status).toMatchObject({
      state: 'USABLE',
      preview: { url, width: 1, height: 1, expiresAt: deadline.toISOString() },
    });
    expect(status).toEqual({
      ...(await service.status(scope, row.assetId)),
      preview: await service.preview(scope, row.assetId),
    });
  });

  it('keeps status usable after preview signing fails and can sign through the preview route for the same asset', async () => {
    const row = artworkRow({ manifest: artworkManifest });
    const scope = { kind: 'guest' as const, shopId: row.shopId, installationGeneration: '1', ownerHash: row.ownerHash };
    let attempts = 0;
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({ get: async () => row }),
      storage: artworkStorage({
        presignRead: async () => {
          if (++attempts === 1) throw new Error('Temporary signing failure');
          return 'https://objects.example.test/private.png';
        },
      }),
      inspect: async () => {
        throw new Error('Already inspected');
      },
    });
    const original = await service.status(scope, row.assetId);
    expect(await service.status(scope, row.assetId, { includePreview: true })).toEqual(original);
    expect(attempts).toBe(1);
    await expect(service.preview(scope, row.assetId)).resolves.toMatchObject({
      url: 'https://objects.example.test/private.png',
      expiresAt: '2026-10-12T12:05:00.000Z',
    });
  });

  it('never signs opted-in guest status without a live, owned and inspected asset', async () => {
    const now = new Date('2026-10-12T12:00:00Z');
    let row = artworkRow({ manifest: artworkManifest });
    const scope = { kind: 'guest' as const, shopId: row.shopId, installationGeneration: '1', ownerHash: row.ownerHash };
    const options = { includePreview: true } as const;
    let signed = 0;
    const service = createArtworkService({
      clock: () => now,
      store: artworkStore({ get: async (requested) => (requested.ownerHash === row.ownerHash ? row : null) }),
      storage: artworkStorage({
        presignRead: async () => {
          signed++;
          return 'https://objects.example.test/private.png';
        },
      }),
      inspect: async () => {
        throw new Error('Unexpected inspection');
      },
    });
    await expect(service.status({ ...scope, ownerHash: 'b'.repeat(64) }, row.assetId, options)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(service.status({ ...scope, authorityExpiresAt: now }, row.assetId, options)).rejects.toMatchObject({
      code: 'EXPIRED',
    });
    for (const overrides of [{ expiresAt: now }, { state: 'DELETING' }, { state: 'DELETED' }] as const) {
      row = artworkRow({ manifest: artworkManifest, ...overrides });
      await expect(service.status(scope, row.assetId, options)).rejects.toMatchObject({ code: 'EXPIRED' });
    }
    for (const state of ['UPLOADING', 'QUEUED', 'INSPECTING', 'PROMOTING', 'REJECTED'] as const) {
      row = artworkRow({ state, manifest: artworkManifest });
      expect(await service.status(scope, row.assetId, options)).not.toHaveProperty('preview');
    }
    row = artworkRow({ state: 'USABLE', manifest: null });
    expect(await service.status(scope, row.assetId, options)).not.toHaveProperty('preview');
    expect(signed).toBe(0);
  });

  it('quote usability requires bound verified ownership even when another guest knows the UUID', async () => {
    const row = artworkRow({
      assetId: 'known-asset',
      ownerHash: 'a'.repeat(64),
      state: 'USABLE',
      manifest: artworkManifest,
      expiresAt: new Date('2026-10-19T12:00:00Z'),
    });
    const store = { readUsability: async () => [row] };
    const request = {
      shopId: 'shop',
      installationGeneration: '1',
      shopTimezone: 'UTC',
      choices: [{ kind: 'revision' as const, id: row.assetId }],
    };
    const clock = () => new Date('2026-10-12T12:00:00Z');
    const scope = { shopId: 'shop', installationGeneration: '1', kind: 'guest' as const, ownerHash: 'b'.repeat(64) };
    expect((await createArtworkUsabilityPort(store, clock, scope).readUsability(request))[0]?.status).toBe(
      'unavailable',
    );
    expect((await createArtworkUsabilityPort(store, clock).readUsability(request))[0]?.status).toBe('unavailable');
    expect(
      (
        await createArtworkUsabilityPort(store, clock, { ...scope, ownerHash: 'a'.repeat(64) }).readUsability(request)
      )[0]?.status,
    ).toBe('usable');
  });

  it('promotes the inspected snapshot despite quarantine overwrite and preserves success when immediate cleanup is unavailable', async () => {
    const original = new Uint8Array([1, 2, 3]);
    const preview = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const row = artworkRow({
      assetId: 'asset',
      declaredBytes: 3,
      declaredMime: 'image/png',
      quarantineKey: 'quarantine/key',
      originalKey: 'originals/key',
      previewKey: 'previews/key.png',
      manifest: null,
    });
    const objects = new Map<string, Uint8Array>([['quarantine/key', original]]);
    const requiredObject = (key: string) => {
      const value = objects.get(key);
      if (!value) throw new Error('Missing fixture object');
      return value;
    };
    const service = createArtworkService({
      store: artworkStore({
        claim: async () => row,
        prepare: async () => row,
        settle: async () => true,
        release: async () => {},
      }),
      storage: artworkStorage({
        read: async ({ key }: { key: string }) => new Uint8Array(requiredObject(key)),
        putImmutable: async ({ key, bytes }: { key: string; bytes: Uint8Array }) => {
          objects.set(key, new Uint8Array(bytes));
        },
        remove: async () => {
          throw new Error('storage cleanup unavailable');
        },
      }),
      inspect: async (bytes) => {
        objects.set('quarantine/key', new Uint8Array([9, 9, 9]));
        return {
          version: 'm6-inspection-v1',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          originalSha256: createHash('sha256').update(bytes).digest('hex'),
          preview,
          previewMimeType: 'image/png',
        };
      },
    });
    await expect(service.process('asset')).resolves.toBe('usable');
    expect(objects.get('originals/key')).toEqual(new Uint8Array([1, 2, 3]));
    expect(objects.get('previews/key.png')).toEqual(preview);
  });
  it('treats the declared type as a hint and promotes the inspected type for storage and download naming', async () => {
    const original = new Uint8Array([255, 216, 255]);
    const preview = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const row = artworkRow({ declaredMime: 'image/png', manifest: null });
    const objects = new Map<string, Uint8Array>([[row.quarantineKey, original]]);
    let prepared: ArtworkRecord['manifest'] = null;
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({
        claim: async () => row,
        prepare: async (_id, _claim, manifest) => {
          prepared = manifest;
          return row;
        },
        settle: async () => true,
        release: async () => {},
        get: async () => ({ ...row, manifest: prepared }),
      }),
      storage: artworkStorage({
        read: async ({ key }) => new Uint8Array(objects.get(key) ?? []),
        putImmutable: async ({ key, bytes }) => {
          objects.set(key, new Uint8Array(bytes));
        },
        remove: async () => {},
        presignRead: async ({ downloadFilename }) => `https://objects.test/${downloadFilename}`,
      }),
      inspect: async (bytes) => ({
        version: 'm6-inspection-v1',
        mimeType: 'image/jpeg',
        width: 3,
        height: 4,
        originalSha256: createHash('sha256').update(bytes).digest('hex'),
        preview,
        previewMimeType: 'image/png',
      }),
    });
    await expect(service.process(row.assetId)).resolves.toBe('usable');
    expect(prepared).toMatchObject({ mimeType: 'image/jpeg', width: 3, height: 4 });
    const merchant = { shopId: 'shop', installationGeneration: '1', kind: 'merchant' as const };
    expect((await service.download(merchant, row.assetId)).url).toBe(`https://objects.test/artwork-${row.assetId}.jpg`);
  });
  it('overlaps independent promotion writes and readbacks without exposing partially verified bytes', async () => {
    const original = new Uint8Array([1, 2, 3]);
    const preview = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const row = artworkRow({ manifest: null });
    const writes: string[] = [],
      reads: string[] = [];
    const originalPut = deferred(),
      previewPut = deferred(),
      originalRead = deferred(),
      previewRead = deferred();
    const firstPut = deferred(),
      firstRead = deferred(),
      originalPutFinished = deferred(),
      originalReadFinished = deferred();
    let settled = 0;
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({
        claim: async () => row,
        prepare: async () => row,
        settle: async () => {
          settled++;
          return true;
        },
      }),
      storage: artworkStorage({
        putImmutable: async ({ key }) => {
          writes.push(key);
          firstPut.resolve();
          await (key === row.originalKey ? originalPut : previewPut).promise;
          if (key === row.originalKey) originalPutFinished.resolve();
        },
        read: async ({ key }) => {
          if (key === row.quarantineKey) return original;
          reads.push(key);
          firstRead.resolve();
          await (key === row.originalKey ? originalRead : previewRead).promise;
          if (key === row.originalKey) originalReadFinished.resolve();
          return key === row.originalKey ? original : preview;
        },
        remove: async () => {},
      }),
      inspect: async () => ({
        version: 'm6-inspection-v1',
        mimeType: 'image/png',
        width: 1,
        height: 1,
        originalSha256: createHash('sha256').update(original).digest('hex'),
        preview,
        previewMimeType: 'image/png',
      }),
    });
    const processing = service.process(row.assetId);
    try {
      await firstPut.promise;
      expect(writes).toEqual([row.originalKey, row.previewKey]);
      originalPut.resolve();
      await originalPutFinished.promise;
      expect(reads).toEqual([]);
      expect(settled).toBe(0);
      previewPut.resolve();
      await firstRead.promise;
      expect(reads).toEqual([row.originalKey, row.previewKey]);
      originalRead.resolve();
      await originalReadFinished.promise;
      expect(settled).toBe(0);
      previewRead.resolve();
      await expect(processing).resolves.toBe('usable');
      expect(settled).toBe(1);
    } finally {
      originalPut.resolve();
      previewPut.resolve();
      originalRead.resolve();
      previewRead.resolve();
      await Promise.allSettled([processing]);
    }
  });

  it.each(['write', 'read'] as const)(
    'drains the sibling %s before releasing a failed promotion claim',
    async (phase) => {
      const original = new Uint8Array([1, 2, 3]);
      const preview = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const row = artworkRow({ manifest: null });
      const failed = deferred(),
        sibling = deferred();
      let siblingStarted = false,
        siblingFinished = false,
        settled = 0,
        released = 0;
      const failOrWait = async (key: string) => {
        if (key === row.originalKey) {
          failed.resolve();
          throw new Error('Synthetic storage unavailable');
        }
        siblingStarted = true;
        await sibling.promise;
        siblingFinished = true;
      };
      const service = createArtworkService({
        clock: () => new Date('2026-10-12T12:00:00Z'),
        store: artworkStore({
          claim: async () => row,
          prepare: async () => row,
          settle: async () => {
            settled++;
            return true;
          },
          release: async (_id, _claim, retryAt) => {
            released++;
            expect(siblingFinished).toBe(true);
            expect(retryAt).toEqual(new Date('2026-10-12T12:00:30Z'));
          },
        }),
        storage: artworkStorage({
          putImmutable: async ({ key }) => {
            if (phase === 'write') await failOrWait(key);
          },
          read: async ({ key }) => {
            if (key === row.quarantineKey) return original;
            if (phase === 'read') await failOrWait(key);
            return key === row.originalKey ? original : preview;
          },
        }),
        inspect: async () => ({
          version: 'm6-inspection-v1',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          originalSha256: createHash('sha256').update(original).digest('hex'),
          preview,
          previewMimeType: 'image/png',
        }),
      });
      const processing = service.process(row.assetId);
      // Observe premature failure while the other storage operation is held.
      void processing.catch(() => {});
      try {
        await failed.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(siblingStarted).toBe(true);
        expect(siblingFinished).toBe(false);
        expect(released).toBe(0);
        expect(settled).toBe(0);
        sibling.resolve();
        await expect(processing).rejects.toMatchObject({ code: 'UNAVAILABLE' });
        expect(released).toBe(1);
        expect(settled).toBe(0);
      } finally {
        sibling.resolve();
        await Promise.allSettled([processing]);
      }
    },
  );

  it.each(['original', 'preview'] as const)(
    'rejects a mismatched %s readback while the other object verifies',
    async (mismatch) => {
      const original = new Uint8Array([1, 2, 3]);
      const preview = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const row = artworkRow({ manifest: null });
      const rejected: string[] = [];
      let settled = 0;
      const service = createArtworkService({
        clock: () => new Date('2026-10-12T12:00:00Z'),
        store: artworkStore({
          claim: async () => row,
          prepare: async () => row,
          settle: async () => {
            settled++;
            return true;
          },
          reject: async (_id, _claim, reason) => {
            rejected.push(reason);
          },
        }),
        storage: artworkStorage({
          putImmutable: async () => {},
          remove: async () => {},
          read: async ({ key }) => {
            if (key === row.quarantineKey) return original;
            if (key === (mismatch === 'original' ? row.originalKey : row.previewKey)) return new Uint8Array([0]);
            return key === row.originalKey ? original : preview;
          },
        }),
        inspect: async () => ({
          version: 'm6-inspection-v1',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          originalSha256: createHash('sha256').update(original).digest('hex'),
          preview,
          previewMimeType: 'image/png',
        }),
      });
      await expect(service.process(row.assetId)).resolves.toBe('rejected');
      expect(settled).toBe(0);
      expect(rejected).toEqual(['INSPECTION_REJECTED']);
    },
  );

  it.each([
    [
      'an image over the pixel limit keeps its own reason (#445)',
      { reason: 'DIMENSIONS_TOO_LARGE' },
      'DIMENSIONS_TOO_LARGE',
    ],
    [
      'an image too heavy to decode within the memory budget keeps its own reason',
      { reason: 'TOO_LARGE_TO_PROCESS' },
      'TOO_LARGE_TO_PROCESS',
    ],
    ['any other policy failure keeps the generic reason', {}, 'INSPECTION_REJECTED'],
    ['an unknown reason is never stored as given', { reason: 'SOMETHING_ELSE' }, 'INSPECTION_REJECTED'],
  ] as const)('%s', async (_label, extra, expected) => {
    const row = artworkRow({ manifest: null });
    const rejected: string[] = [];
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({
        claim: async () => row,
        reject: async (_id: string, _claim: string, reason: string) => {
          rejected.push(reason);
        },
      }),
      storage: artworkStorage({ read: async () => new Uint8Array([1, 2, 3]), remove: async () => {} }),
      inspect: async () => {
        throw Object.assign(new Error('Artwork rejected'), { code: 'REJECTED', ...extra });
      },
    });
    await expect(service.process(row.assetId)).resolves.toBe('rejected');
    expect(rejected).toEqual([expected]);
  });

  it('bounds missing upload retries by the grant deadline without inspecting absent bytes', async () => {
    let now = new Date('2026-10-12T12:00:00Z');
    const row = artworkRow({
      assetId: 'missing',
      manifest: null,
      quarantineKey: 'quarantine/missing',
      uploadUntil: new Date(+now + 300000),
    });
    const releases: Date[] = [],
      rejections: string[] = [];
    const service = createArtworkService({
      clock: () => now,
      store: artworkStore({
        claim: async () => row,
        release: async (_id: string, _claim: string, retryAt: Date) => {
          releases.push(retryAt);
        },
        reject: async (_id: string, _claim: string, reason: string) => {
          rejections.push(reason);
        },
      }),
      storage: artworkStorage({
        read: async () => {
          throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
        },
        remove: async () => {},
      }),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    await expect(service.process('missing')).resolves.toBe('retry_scheduled');
    expect(releases).toEqual([new Date('2026-10-12T12:00:30Z')]);
    expect(rejections).toEqual([]);
    now = row.uploadUntil;
    await expect(service.process('missing')).resolves.toBe('rejected');
    expect(rejections).toEqual(['UPLOAD_MISSING']);
    expect(releases).toHaveLength(1);
  });
  it('continues unrelated erasure when quarantine and another expired asset fail', async () => {
    const removed: string[] = [],
      failures: string[] = [],
      finished: string[] = [],
      attempted: string[] = [];
    const row = (assetId: string) =>
      artworkRow({
        assetId,
        quarantineKey: `quarantine/${assetId}`,
        originalKey: `originals/${assetId}`,
        previewKey: `previews/${assetId}`,
      });
    const recorded: string[] = [];
    const service = createArtworkService({
      onCleanupError: (code) => {
        failures.push(code);
      },
      store: artworkStore({
        recordCleanupFailure: async (id, kind, failure) => {
          recorded.push(`${id}:${kind}:${failure}`);
          return { attempts: 1, review: false };
        },
        selectQuarantineCleanup: async () => [row('quarantine-fails'), row('quarantine-ok')],
        markQuarantineCleanupAttempt: async (id: string) => {
          attempted.push(id);
          return true;
        },
        markQuarantineCleaned: async () => {},
        selectExpired: async () => [row('expired-fails'), row('expired-ok')],
        markDeleting: async (id: string) => row(id),
        finishDeleting: async (id: string) => {
          finished.push(id);
        },
      }),
      storage: artworkStorage({
        remove: async ({ key }: { key: string }) => {
          removed.push(key);
          if (key.includes('fails')) throw new Error('delete unavailable');
        },
      }),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    await expect(service.cleanup()).resolves.toBe(1);
    expect(attempted).toEqual(['quarantine-fails', 'quarantine-ok']);
    expect(finished).toEqual(['expired-ok']);
    expect(failures).toEqual(['ARTWORK_CLEANUP_UNAVAILABLE', 'ARTWORK_CLEANUP_UNAVAILABLE']);
    // Each failed attempt is recorded against its own asset and kind, with a bounded code (#474).
    expect(recorded).toEqual([
      'quarantine-fails:quarantine:STORAGE_UNAVAILABLE',
      'expired-fails:deletion:STORAGE_UNAVAILABLE',
    ]);
    expect(removed).toContain('quarantine/quarantine-ok');
    expect(removed).toContain('previews/expired-ok');
  });
  it('completes a sweep and reports a code when the review count is unavailable', async () => {
    const failures: [string, number | undefined][] = [],
      reviews: number[] = [];
    const service = createArtworkService({
      onCleanupError: (code, attempts) => {
        failures.push([code, attempts]);
      },
      onCleanupReview: (count) => {
        reviews.push(count);
      },
      store: artworkStore({
        selectQuarantineCleanup: async () => [],
        selectExpired: async () => [artworkRow({ assetId: 'expired' })],
        markDeleting: async () => artworkRow({ assetId: 'expired' }),
        finishDeleting: async () => {},
        countCleanupReview: async () => {
          throw new Error('database unavailable');
        },
      }),
      storage: artworkStorage({ remove: async () => {} }),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    await expect(service.cleanup(20)).resolves.toBe(1);
    expect(failures).toEqual([['ARTWORK_CLEANUP_UNAVAILABLE', undefined]]);
    expect(reviews).toEqual([]);
  });
  it('keeps the authenticated guest session owner instead of returning an unrelated capability', async () => {
    const service = createArtworkService({
      store: artworkStore({ create: async (row: ArtworkRecord) => row }),
      storage: artworkStorage({ presignUpload: async () => ({ url: 'https://storage.invalid/upload', headers: {} }) }),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    const result = await service.begin(
      { shopId: 'shop', installationGeneration: '1', kind: 'guest', ownerHash: 'a'.repeat(64) },
      { contentType: 'image/png', byteLength: 10 },
    );
    expect(result).not.toHaveProperty('capability');
  });
  it.each(['merchant', 'guest'] as const)(
    'records trusted %s upload provenance before signing a private upload',
    async (kind) => {
      let created: ArtworkRecord | undefined;
      const service = createArtworkService({
        store: artworkStore({
          create: async (row: ArtworkRecord) => {
            created = row;
            return row;
          },
        }),
        storage: artworkStorage({
          presignUpload: async () => ({ url: 'https://storage.invalid/upload', headers: {} }),
        }),
        inspect: async () => {
          throw new Error('must not inspect');
        },
      });
      await service.begin(
        { shopId: 'shop', installationGeneration: '1', kind, ownerHash: 'a'.repeat(64) },
        { contentType: 'image/png', byteLength: 10 },
      );
      expect(created).toHaveProperty('ownerKind', kind);
    },
  );
  it('allows explicit policy-authorized logo-later intents while refusing arbitrary deferred ids', async () => {
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({ readUsability: async () => [] }),
      storage: artworkStorage({}),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    const request = {
      shopId: 'shop',
      installationGeneration: '1',
      shopTimezone: 'UTC',
      choices: [{ kind: 'deferred' as const, id: 'explicit-logo-later' }],
    };
    expect(
      (
        await service
          .quoteArtworkFor({ shopId: 'shop', installationGeneration: '1', kind: 'merchant' })
          .readUsability(request)
      )[0]?.status,
    ).toBe('unavailable');
    expect(
      (
        await service
          .quoteArtworkFor({ shopId: 'shop', installationGeneration: '1', kind: 'merchant' })
          .readUsability({ ...request, permittedDeferredIntentIds: ['other-intent'] })
      )[0]?.status,
    ).toBe('unavailable');
    const [accepted] = await service
      .quoteArtworkFor({ shopId: 'shop', installationGeneration: '1', kind: 'merchant' })
      .readUsability({
        ...request,
        permittedDeferredIntentIds: ['explicit-logo-later'],
      });
    expect(accepted?.status).toBe('usable');
    expect(accepted?.lastFullyUsableLocalDay).toBe(20740);
  });
  it('allows quote usability through the full local day immediately before midnight expiry', async () => {
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({
        readUsability: async () => [
          artworkRow({
            assetId: 'asset',
            state: 'USABLE',
            manifest: artworkManifest,
            expiresAt: new Date('2026-10-19T00:00:00Z'),
          }),
        ],
      }),
      storage: artworkStorage({}),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    const [result] = await service
      .quoteArtworkFor({ shopId: 'shop', installationGeneration: '1', kind: 'merchant' })
      .readUsability({
        shopId: 'shop',
        installationGeneration: '1',
        shopTimezone: 'UTC',
        choices: [{ kind: 'revision', id: 'asset' }],
      });
    expect(result?.lastFullyUsableLocalDay).toBe(20744);
  });
  it('does not issue an upload before a bounded owned session is durably admitted', async () => {
    const calls: string[] = [];
    const service = createArtworkService({
      clock: () => new Date('2026-10-12T12:00:00Z'),
      store: artworkStore({
        create: async () => {
          calls.push('admitted');
          throw new Error('inactive tenant');
        },
      }),
      storage: artworkStorage({
        presignUpload: async () => {
          calls.push('signed');
          return { url: 'https://storage.invalid', headers: {} };
        },
      }),
      inspect: async () => {
        throw new Error('must not inspect');
      },
    });
    await expect(
      service.begin(
        { shopId: 'shop', installationGeneration: '1', kind: 'merchant' },
        {
          contentType: 'image/png',
          byteLength: 10,
        },
      ),
    ).rejects.toThrow('inactive tenant');
    expect(calls).toEqual(['admitted']);
  });
});

it('post-order authority bounds upload/original/preview expiry without extending the original resource deadline', async () => {
  const now = new Date('2026-11-05T12:00:00Z');
  const deadline = new Date(+now + 60000);
  const scope = {
    kind: 'guest' as const,
    shopId: 'shop',
    installationGeneration: '1',
    ownerHash: 'a'.repeat(64),
    authorityExpiresAt: deadline,
  };
  let created: ArtworkRecord | undefined;
  let uploadExpiry: Date | undefined;
  let previewExpiry: Date | undefined;
  const service = createArtworkService({
    clock: () => now,
    inspect: async () => {
      throw new Error('unused');
    },
    store: artworkStore({
      create: async (row) => {
        created = row;
        return row;
      },
      get: async () => artworkRow({ state: 'USABLE', manifest: artworkManifest, expiresAt: new Date(+now + 86400000) }),
    }),
    storage: artworkStorage({
      presignUpload: async (value) => {
        uploadExpiry = value.expiresAt;
        return { url: 'https://objects.example.test/upload', headers: {} };
      },
      presignRead: async (value) => {
        previewExpiry = value.expiresAt;
        return 'https://objects.example.test/preview';
      },
    }),
  });
  await service.begin(scope, { contentType: 'image/png', byteLength: 3 });
  expect(created?.expiresAt).toEqual(deadline);
  expect(uploadExpiry).toEqual(deadline);
  await service.preview(scope, 'asset');
  expect(previewExpiry).toEqual(deadline);
  await expect(
    service.begin({ ...scope, authorityExpiresAt: now }, { contentType: 'image/png', byteLength: 3 }),
  ).rejects.toMatchObject({ code: 'EXPIRED' });
});
it('gives 10 minutes to send a file of up to 20 MiB, and 5 minutes to a link that reads one', async () => {
  const now = new Date('2026-12-25T12:00:00Z');
  const expiries: Date[] = [];
  const service = createArtworkService({
    clock: () => now,
    inspect: async () => {
      throw new Error('unused');
    },
    store: artworkStore({
      create: async (row) => row,
      get: async () => artworkRow({ state: 'USABLE', manifest: artworkManifest, expiresAt: new Date(+now + 86400000) }),
    }),
    storage: artworkStorage({
      presignUpload: async ({ expiresAt }) => {
        expiries.push(expiresAt);
        return { url: 'https://objects.example.test/upload', headers: {} };
      },
      presignRead: async ({ expiresAt }) => {
        expiries.push(expiresAt);
        return 'https://objects.example.test/file';
      },
    }),
  });
  const scope = { kind: 'merchant' as const, shopId: 'shop', installationGeneration: '1' };
  await service.begin(scope, { contentType: 'image/jpeg', byteLength: 20 * 1024 * 1024 });
  await service.preview(scope, 'asset');
  await service.download(scope, 'asset');
  expect(expiries.map((expiresAt) => (+expiresAt - +now) / 60_000)).toEqual([10, 5, 5]);
  await expect(
    service.begin(scope, { contentType: 'image/jpeg', byteLength: 20 * 1024 * 1024 + 1 }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
});
