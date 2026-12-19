import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArtworkUpload as createMerchantArtworkUpload } from '../../../../frontend/admin/src/islands/artwork-upload.ts';
import { createArtworkUpload, type JsonApi } from '../../src/islands/artwork-upload.ts';
import { artworkFixture, artworkStatus } from '../http-fixtures.mts';

/** Uploads a file over private storage that accepts it; everything after the first completion reaches `api`. */
function upload(
  api: JsonApi,
  options: Partial<Parameters<typeof createArtworkUpload>[0]> & { signal?: AbortSignal } = {},
) {
  const { signal, ...input } = options;
  let completed = false;
  return createArtworkUpload({
    put: async () => new Response(null, { status: 200 }),
    pause: async () => {},
    ...input,
    api: async (path, init) => {
      if (path === '/api/artwork')
        return {
          assetId: 'retained',
          expiresAt: '2099-01-08T00:00:00Z',
          upload: { url: 'https://private.example/q', headers: {} },
        };
      if (path.endsWith('/complete') && !completed) {
        completed = true;
        return {};
      }
      return api(path, init);
    },
  }).upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {}, signal);
}

test('malformed admission never dispatches private bytes or a completion command', async () => {
  for (const admission of [
    { assetId: 'a', expiresAt: '2099-01-01T00:00:00Z', upload: { url: 'http://private.example/q', headers: {} } },
    { assetId: 'a', expiresAt: 'not-an-instant', upload: { url: 'https://private.example/q', headers: {} } },
  ]) {
    let puts = 0,
      completions = 0;
    const flow = createArtworkUpload({
      api: async (path) => {
        if (path === '/api/artwork') return admission;
        if (path.endsWith('/complete')) {
          completions++;
          return { state: 'QUEUED' };
        }
        if (path.endsWith('/status')) return { state: 'USABLE', expiresAt: '2099-01-01T00:00:00Z' };
        return { url: 'https://private.example/preview.png', width: 20, height: 10, expiresAt: '2099-01-01T00:00:00Z' };
      },
      put: async () => {
        puts++;
        return new Response(null, { status: 200 });
      },
      pause: async () => {},
    });
    await assert.rejects(
      flow.upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {}),
      /Invalid private upload/,
    );
    assert.equal(puts, 0);
    assert.equal(completions, 0);
  }
});

test('private direct upload completes before polling and exposes only verified raster preview', async () => {
  const steps: string[] = [];
  let reads = 0;
  const api: JsonApi = async (path, _init) => {
    steps.push(path);
    if (path === '/api/artwork')
      return {
        assetId: 'a',
        upload: { url: 'https://private.example/quarantine', headers: { 'content-type': 'image/svg+xml' } },
        expiresAt: '2099-01-01T00:00:00Z',
      };
    if (path.endsWith('complete')) return { state: 'QUEUED' };
    if (path.endsWith('status'))
      return { state: ++reads === 1 ? 'INSPECTING' : 'USABLE', expiresAt: '2099-01-01T00:00:00Z' };
    return { url: 'https://private.example/previews/a.png', width: 20, height: 10, expiresAt: '2099-01-01T00:00:00Z' };
  };
  const flow = createArtworkUpload({
    api,
    put: async (url, init) => {
      assert.equal(url, 'https://private.example/quarantine');
      assert(init);
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      steps.push('PUT');
      return new Response(null, { status: 200 });
    },
    pause: async () => {},
  });
  const result = await flow.upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {});
  assert.deepEqual(steps, [
    '/api/artwork',
    'PUT',
    '/api/artwork/a/complete',
    '/api/artwork/a/status',
    '/api/artwork/a/status',
    '/api/artwork/a/preview',
  ]);
  assert.equal(result.aspectRatio, 2);
});
test('oversize, inspection rejection and cancelled uploads never expose a preview', async () => {
  let calls = 0;
  const flow = createArtworkUpload({
    api: async (path) => {
      calls++;
      return path === '/api/artwork'
        ? { assetId: 'a', expiresAt: '2099-01-01T00:00:00Z', upload: { url: 'https://private.example/q', headers: {} } }
        : { state: 'REJECTED', expiresAt: '2099-01-01T00:00:00Z' };
    },
    put: async () => new Response(null, { status: 200 }),
    pause: async () => {},
  });
  await assert.rejects(
    flow.upload(new File([new Uint8Array(5242881)], 'huge.png', { type: 'image/png' }), () => {}),
    /5 MiB/,
  );
  assert.equal(calls, 0);
  await assert.rejects(
    flow.upload(new File(['abc'], 'image.png', { type: 'image/png' }), () => {}),
    /rejected/,
  );
  const controller = new AbortController();
  controller.abort();
  const prior = calls;
  await assert.rejects(
    flow.upload(new File(['abc'], 'image.png', { type: 'image/png' }), () => {}, controller.signal),
    { name: 'AbortError' },
  );
  assert.equal(calls, prior);
});

test('a pixel-limit or memory-limit rejection carries its reason to the caller; other rejections do not', async () => {
  const flow = (status: Record<string, unknown>) =>
    createArtworkUpload({
      api: async (path) =>
        path === '/api/artwork'
          ? {
              assetId: 'a',
              expiresAt: '2099-01-01T00:00:00Z',
              upload: { url: 'https://private.example/q', headers: {} },
            }
          : { state: 'REJECTED', expiresAt: '2099-01-01T00:00:00Z', ...status },
      put: async () => new Response(null, { status: 200 }),
      pause: async () => {},
    });
  const file = () => new File(['abc'], 'image.png', { type: 'image/png' });
  for (const reason of ['DIMENSIONS_TOO_LARGE', 'TOO_LARGE_TO_PROCESS'])
    await assert.rejects(
      flow({ rejection: reason }).upload(file(), () => {}),
      { status: 422, reason },
    );
  for (const rejection of ['INSPECTION_REJECTED', 'UPLOAD_MISSING', null, 7, undefined])
    await assert.rejects(
      flow({ rejection }).upload(file(), () => {}),
      (error: Record<string, unknown>) => {
        assert.equal(error.status, 422);
        assert.equal('reason' in error, false);
        return true;
      },
    );
});

test('expired derivative is renewed for the same retained artwork without uploading again', async () => {
  const calls: string[] = [];
  const flow = createArtworkUpload({
    includeStatusPreview: true,
    api: async (path) => {
      calls.push(path);
      if (path.endsWith('/status')) return { state: 'USABLE', expiresAt: '2099-01-08T00:00:00Z' };
      return {
        url: 'https://private.example/previews/renewed.png',
        width: 30,
        height: 10,
        expiresAt: '2099-01-01T00:05:00Z',
      };
    },
    put: async () => {
      throw new Error('renewal must never upload');
    },
  });
  const renewed = await flow.renew({
    assetId: 'same-asset',
    url: 'https://private.example/expired.png',
    aspectRatio: 3,
    expiresAt: '2020-01-01T00:00:00Z',
    assetExpiresAt: '2099-01-08T00:00:00Z',
  });
  assert.equal(renewed.assetId, 'same-asset');
  assert.equal(renewed.assetExpiresAt, '2099-01-08T00:00:00Z');
  assert.equal(renewed.url, 'https://private.example/previews/renewed.png');
  assert.deepEqual(calls, ['/api/artwork/same-asset/status', '/api/artwork/same-asset/preview']);
});

test('renewal refuses erased artwork and preserves authorization failures', async () => {
  const asset = {
    assetId: 'retained',
    url: 'https://private.example/old.png',
    aspectRatio: 1,
    expiresAt: '2020-01-01T00:00:00Z',
    assetExpiresAt: '2099-01-08T00:00:00Z',
  };
  let previews = 0;
  const gone = createArtworkUpload({
    api: async (path) => {
      if (path.endsWith('/preview')) previews++;
      return { state: 'DELETED', expiresAt: '2099-01-08T00:00:00Z' };
    },
  });
  await assert.rejects(gone.renew(asset), { status: 410 });
  assert.equal(previews, 0);
  const denied = Object.assign(new Error('Permission removed'), { status: 403 });
  await assert.rejects(
    createArtworkUpload({
      api: async () => {
        throw denied;
      },
    }).renew(asset),
    (error) => error === denied,
  );
});

test('an acknowledged PUT reconciles an unqueued completion and refuses terminal artwork', async () => {
  const expiresAt = '2099-01-08T00:00:00Z';
  const calls: string[] = [];
  let completions = 0;
  const flow = createArtworkUpload({
    api: async (path) => {
      calls.push(path);
      if (path === '/api/artwork')
        return { assetId: 'retained', expiresAt, upload: { url: 'https://private.example/q', headers: {} } };
      if (path.endsWith('/complete')) {
        completions++;
        return {};
      }
      // The first completion after the PUT never reached the queue.
      if (path.endsWith('/status')) return { state: completions < 2 ? 'UPLOADING' : 'USABLE', expiresAt };
      return { url: 'https://private.example/verified.png', width: 10, height: 10, expiresAt: '2099-01-01T00:05:00Z' };
    },
    put: async () => new Response(null, { status: 200 }),
    pause: async () => {},
  });
  const result = await flow.upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {});
  assert.equal(result.assetId, 'retained');
  assert.deepEqual(calls, [
    '/api/artwork',
    '/api/artwork/retained/complete',
    '/api/artwork/retained/status',
    '/api/artwork/retained/complete',
    '/api/artwork/retained/status',
    '/api/artwork/retained/preview',
  ]);
  for (const [state, status] of [
    ['REJECTED', 422],
    ['DELETED', 410],
    ['DELETING', 410],
  ]) {
    await assert.rejects(
      upload(async (path) => {
        assert.ok(path.endsWith('/status'), 'terminal artwork must not obtain a preview or be completed again');
        return { state, expiresAt };
      }),
      { status },
    );
  }
});

test('cancelling a pending upload prevents stale status from obtaining or exposing a preview', async () => {
  const controller = new AbortController();
  let requested: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let release: (value: unknown) => void = () => {};
  const delayed = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  let previews = 0;
  const pending = upload(
    async (path) => {
      if (path.endsWith('/status?includePreview=1')) {
        requested();
        return delayed;
      }
      previews++;
      return { url: 'https://private.example/stale.png', width: 10, height: 10, expiresAt: '2099-01-01T00:05:00Z' };
    },
    { includeStatusPreview: true, signal: controller.signal },
  );
  await started;
  controller.abort();
  release({
    state: 'USABLE',
    expiresAt: '2099-01-08T00:00:00Z',
    preview: { url: 'https://private.example/stale.png', width: 10, height: 10, expiresAt: '2099-01-01T00:05:00Z' },
  });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(previews, 0);
});

test('merchant upload and repeated completion cross the HTTPS proxy origin gate without relaxing authentication or CSRF', async () => {
  const { createRequire } = await import('node:module');
  const { dirname, join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { isForbiddenCrossOriginRequest } = await import(
    pathToFileURL(
      join(dirname(createRequire(import.meta.url).resolve('astro/package.json')), 'dist/core/app/origin-check.js'),
    ).href
  );
  const { handleArtworkRequest } = await import('../../src/server/artwork/http.ts');
  const id = '00000000-0000-4000-8000-000000000001';
  const actor = {
    shop: 'alpha.myshopify.com',
    shopId: 'gid://shopify/Shop/1',
    installationId: 'i',
    tenantShopId: 'tenant-1',
    installationGeneration: '4',
    staffId: 's',
    sessionId: 'ss',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
    canReadArtwork: true,
    canUploadArtwork: true,
  };
  let completionHeaders: HeadersInit | undefined;
  let completed = 0;
  const services = {
    appOrigin: 'https://app.example.test',
    authenticate: async () => actor,
    artwork: artworkFixture({
      complete: async () => {
        completed++;
        return artworkStatus({ state: 'QUEUED' });
      },
    }),
  };
  const complete = async (headers: HeadersInit | undefined, origin = services.appOrigin, authenticated = true) => {
    const request = new Request(`http://app.example.test/api/artwork/${id}/complete`, {
      method: 'POST',
      headers: {
        ...Object.fromEntries(new Headers(headers)),
        Origin: origin,
        ...(authenticated ? { Authorization: 'Bearer synthetic' } : {}),
      },
    });
    assert.equal(await request.clone().text(), '');
    if (isForbiddenCrossOriginRequest(request, new URL(request.url), false)) return new Response(null, { status: 403 });
    return handleArtworkRequest(request, services, { kind: 'complete', audience: 'merchant', assetId: id });
  };
  const flow = createArtworkUpload({
    api: async (path, init) => {
      if (path === '/api/artwork')
        return {
          assetId: id,
          upload: { url: 'https://private.example/quarantine', headers: {} },
          expiresAt: '2099-01-01T00:00:00Z',
        };
      if (path.endsWith('/complete')) {
        assert(init);
        completionHeaders = init.headers;
        const response = await complete(init.headers);
        assert.equal(response.status, 202, 'empty JSON completion must reach the authenticated handler behind HTTPS');
        return response.json();
      }
      // Still uploading after the first completion, so the client completes again while polling.
      if (path.endsWith('/status'))
        return { state: completed < 2 ? 'UPLOADING' : 'USABLE', expiresAt: '2099-01-01T00:00:00Z' };
      return { url: 'https://private.example/preview.png', width: 20, height: 10, expiresAt: '2099-01-01T00:00:00Z' };
    },
    put: async () => new Response(null, { status: 200 }),
    pause: async () => {},
  });
  await flow.upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {});
  assert.equal(completed, 2);
  assert.equal((await complete(completionHeaders, 'https://foreign.example')).status, 403);
  assert.equal((await complete(completionHeaders, services.appOrigin, false)).status, 401);
  assert.equal(completed, 2, 'denied callers cannot complete an upload');
});

test('processing checks discover a verified image within half a second of completion during the first six seconds', async () => {
  let elapsed = 0;
  const observed: number[] = [];
  const result = await upload(
    async (path) => {
      if (path.endsWith('/status')) {
        observed.push(elapsed);
        return { state: elapsed >= 3200 ? 'USABLE' : 'PROMOTING', expiresAt: '2099-01-08T00:00:00Z' };
      }
      return { url: 'https://private.example/verified.png', width: 10, height: 10, expiresAt: '2099-01-01T00:05:00Z' };
    },
    {
      pause: async (ms) => {
        elapsed += ms;
      },
    },
  );
  assert.equal(result.assetId, 'retained');
  assert.equal(elapsed, 3500);
  assert.equal(observed.length, 8, 'Brief fast checks remain bounded rather than polling continuously');
});

test('longer processing backs off after the bounded fast-check window', async () => {
  let elapsed = 0;
  const observed: number[] = [];
  await upload(
    async (path) => {
      if (path.endsWith('/status')) {
        observed.push(elapsed);
        return { state: elapsed >= 10000 ? 'USABLE' : 'INSPECTING', expiresAt: '2099-01-08T00:00:00Z' };
      }
      return { url: 'https://private.example/verified.png', width: 10, height: 10, expiresAt: '2099-01-01T00:05:00Z' };
    },
    {
      pause: async (ms) => {
        elapsed += ms;
      },
    },
  );
  assert.equal(elapsed, 10000);
  assert.equal(observed.length, 15);
  assert.deepEqual(
    observed.filter((time) => time >= 6000),
    [6000, 8000, 10000],
  );
});

test('faster polling retains the complete processing wait budget and cancellation prevents the next read', async () => {
  let waited = 0,
    totalReads = 0;
  const slow = upload(
    async () => {
      totalReads++;
      return { state: 'QUEUED', expiresAt: '2099-01-08T00:00:00Z' };
    },
    {
      pause: async (ms) => {
        waited += ms;
      },
    },
  );
  await assert.rejects(slow, /still processing/);
  assert.equal(waited, 240000);
  assert.ok(totalReads <= 129, 'The fast window must not become sustained high-frequency polling');
  const controller = new AbortController();
  let reads = 0;
  const cancelled = upload(
    async () => {
      reads++;
      return { state: 'QUEUED', expiresAt: '2099-01-08T00:00:00Z' };
    },
    {
      signal: controller.signal,
      pause: async () => {
        controller.abort();
      },
    },
  );
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(reads, 1);
});

test('files with an empty or alias browser type declare the supported type from their name or alias', async () => {
  for (const [file, expected] of [
    [new File(['x'], 'Photo.JFIF', { type: '' }), 'image/jpeg'],
    [new File(['x'], 'scan.jpg', { type: 'image/pjpeg' }), 'image/jpeg'],
    [new File(['x'], 'logo.svg', { type: 'application/octet-stream' }), 'image/svg+xml'],
  ] as const) {
    let declared: unknown;
    const flow = createArtworkUpload({
      api: async (path, init) => {
        if (path === '/api/artwork') {
          declared = JSON.parse(String(init?.body)).contentType;
          return {};
        }
        throw new Error('unexpected request');
      },
      put: async () => new Response(null, { status: 200 }),
      pause: async () => {},
    });
    await assert.rejects(
      flow.upload(file, () => {}),
      /Invalid private upload/,
    );
    assert.equal(declared, expected, file.name);
  }
  const unsupported = createArtworkUpload({
    api: async () => assert.fail('unsupported files must not be admitted'),
    put: async () => new Response(null, { status: 200 }),
    pause: async () => {},
  });
  await assert.rejects(unsupported.upload(new File(['x'], 'logo.webp', { type: 'image/webp' }), () => {}));
});

/** What the buyer and the merchant client share. Both run these before they become one. */
for (const [name, create] of [
  ['buyer', createArtworkUpload],
  ['merchant', createMerchantArtworkUpload],
] as const) {
  const expiresAt = '2099-01-08T00:00:00Z';
  const admission = {
    assetId: 'a',
    expiresAt,
    upload: { url: 'https://private.example/q', headers: { 'x-signed': '1' } },
  };
  const preview = { url: 'https://private.example/p.png', width: 20, height: 10, expiresAt: '2099-01-01T00:05:00Z' };
  const file = () => new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' });
  const retained = {
    assetId: 'a',
    url: preview.url,
    aspectRatio: 2,
    expiresAt: preview.expiresAt,
    assetExpiresAt: expiresAt,
  };
  const stored: typeof fetch = async () => new Response(null, { status: 200 });

  test(`${name}: a refused storage PUT never completes the upload`, async () => {
    const calls: string[] = [];
    const flow = create({
      api: async (path) => {
        calls.push(path);
        return admission;
      },
      put: async (_url, init) => {
        assert.equal(init?.method, 'PUT');
        assert.equal(init?.redirect, 'error');
        assert.deepEqual(init?.headers, { 'x-signed': '1' });
        return new Response(null, { status: 403 });
      },
    });
    await assert.rejects(
      flow.upload(file(), () => {}),
      (error: Record<string, unknown>) => error.status === undefined,
    );
    assert.deepEqual(calls, ['/api/artwork']);
  });

  test(`${name}: an API failure reaches the caller unchanged at every step`, async () => {
    for (const failing of [
      '/api/artwork',
      '/api/artwork/a/complete',
      '/api/artwork/a/status',
      '/api/artwork/a/preview',
    ]) {
      const failure = Object.assign(new Error('Limited'), { status: 429, code: 'RATE_LIMITED', retryAfter: 60 });
      const flow = create({
        api: async (path) => {
          if (path === failing) throw failure;
          if (path === '/api/artwork') return admission;
          return path.endsWith('/status') ? { state: 'USABLE', expiresAt } : preview;
        },
        put: stored,
        pause: async () => {},
      });
      await assert.rejects(
        flow.upload(file(), () => {}),
        (error) => error === failure,
        failing,
      );
    }
  });

  test(`${name}: artwork that expires while it is checked ends as 410 without another read`, async () => {
    const soon = new Date(Date.now() + 40).toISOString();
    let reads = 0;
    const flow = create({
      api: async (path) => {
        if (path === '/api/artwork') return { ...admission, expiresAt: soon };
        if (path.endsWith('/status')) reads++;
        return { state: 'INSPECTING', expiresAt };
      },
      put: stored,
      pause: () => new Promise((resolve) => setTimeout(resolve, 60)),
    });
    await assert.rejects(
      flow.upload(file(), () => {}),
      { status: 410 },
    );
    assert.equal(reads, 1);
  });

  test(`${name}: a status without a usable state or expiry is refused, not polled`, async () => {
    for (const status of [
      null,
      {},
      { state: 'NEW', expiresAt },
      { state: 'INSPECTING' },
      { state: 'USABLE', expiresAt: 'x' },
    ]) {
      let reads = 0;
      const flow = create({
        api: async (path) => {
          if (path === '/api/artwork') return admission;
          if (path.endsWith('/status')) reads++;
          return path.endsWith('/status') ? status : {};
        },
        put: stored,
        pause: async () => {},
      });
      await assert.rejects(
        flow.upload(file(), () => {}),
        (error: Record<string, unknown>) => error.status === undefined,
      );
      assert.equal(reads, 1);
    }
  });

  test(`${name}: an invalid or insecure preview is never returned`, async () => {
    for (const broken of [
      { url: 'http://private.example/p.png' },
      { width: 0 },
      { height: '10' },
      { expiresAt: '2020-01-01T00:00:00Z' },
    ])
      await assert.rejects(
        create({
          api: async (path) => (path.endsWith('/status') ? { state: 'USABLE', expiresAt } : { ...preview, ...broken }),
        }).renew(retained),
      );
  });

  test(`${name}: expired artwork is not renewed and needs no request`, async () => {
    const flow = create({ api: async () => assert.fail('expired artwork must not be read') });
    await assert.rejects(flow.renew({ ...retained, assetExpiresAt: '2020-01-01T00:00:00Z' }), { status: 410 });
  });

  test(`${name}: cancelling stops the PUT and the wait between checks at once`, async () => {
    const duringPut = new AbortController();
    const calls: string[] = [];
    const putting = create({
      api: async (path) => {
        calls.push(path);
        return admission;
      },
      put: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          duringPut.abort();
        }),
    }).upload(file(), () => {}, duringPut.signal);
    await assert.rejects(putting, { name: 'AbortError' });
    assert.deepEqual(calls, ['/api/artwork']);

    const duringWait = new AbortController();
    let reads = 0;
    const started = performance.now();
    const waiting = create({
      api: async (path) => {
        if (path === '/api/artwork') return admission;
        if (path.endsWith('/status')) {
          reads++;
          setTimeout(() => duringWait.abort(), 10);
        }
        return { state: 'INSPECTING', expiresAt };
      },
      put: stored,
    }).upload(file(), () => {}, duringWait.signal);
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.equal(reads, 1);
    assert.ok(performance.now() - started < 400, 'the wait ends with the cancellation, not with its timer');
  });
}

test('the buyer phases change to processing before the completion is sent', async () => {
  const seen: string[] = [];
  await createArtworkUpload({
    api: async (path) => {
      seen.push(path.replace('/api/artwork', ''));
      if (path === '/api/artwork')
        return {
          assetId: 'a',
          expiresAt: '2099-01-08T00:00:00Z',
          upload: { url: 'https://private.example/q', headers: {} },
        };
      if (path.endsWith('/status')) return { state: 'USABLE', expiresAt: '2099-01-08T00:00:00Z' };
      return { url: 'https://private.example/p.png', width: 1, height: 1, expiresAt: '2099-01-01T00:05:00Z' };
    },
    put: async () => new Response(null, { status: 200 }),
  }).upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), (state) => seen.push(state));
  assert.deepEqual(seen, [
    'Allocating private upload',
    '',
    'Uploading',
    'Processing artwork',
    '/a/complete',
    '/a/status',
    '/a/preview',
  ]);
});

test('a merchant upload is retained after its PUT and resumed without admission or a second PUT', async () => {
  const expiresAt = '2099-01-08T00:00:00Z';
  const calls: string[] = [];
  let pending: { assetId: string; assetExpiresAt: string } | undefined;
  let completions = 0;
  const api: JsonApi = async (path) => {
    calls.push(path.replace('/api/artwork', ''));
    if (path === '/api/artwork')
      return { assetId: 'a', expiresAt, upload: { url: 'https://private.example/q', headers: {} } };
    if (path.endsWith('/complete') && ++completions === 1) throw new Error('Connection lost');
    if (path.endsWith('/status')) return { state: completions < 2 ? 'UPLOADING' : 'USABLE', expiresAt };
    return { url: 'https://private.example/p.png', width: 1, height: 1, expiresAt: '2099-01-01T00:05:00Z' };
  };
  const put: typeof fetch = async () => {
    assert.equal(pending, undefined, 'nothing is retained before storage has the file');
    return new Response(null, { status: 200 });
  };
  const pause = async () => {};
  await assert.rejects(
    createMerchantArtworkUpload({
      api,
      put,
      pause,
      onPending: (asset) => {
        pending = asset;
      },
    }).upload(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), () => {}),
    /Connection lost/,
  );
  assert.deepEqual(pending, { assetId: 'a', assetExpiresAt: expiresAt });
  const result = await createMerchantArtworkUpload({
    api,
    put: async () => assert.fail('no second PUT'),
    pause,
  }).resume({ assetId: 'a', assetExpiresAt: expiresAt }, () => {});
  assert.equal(result.assetId, 'a');
  assert.deepEqual(calls, ['', '/a/complete', '/a/status', '/a/complete', '/a/status', '/a/preview']);
});

test('a merchant upload waits at most four minutes and names every refusal by type', async () => {
  const expiresAt = '2099-01-08T00:00:00Z';
  const asset = { assetId: 'a', assetExpiresAt: expiresAt };
  let waited = 0;
  const polling = createMerchantArtworkUpload({
    api: async () => ({ state: 'QUEUED', expiresAt }),
    pause: async (ms) => {
      waited += ms;
    },
  });
  await assert.rejects(
    polling.resume(asset, () => {}),
    { reason: 'processing-timeout', status: undefined },
  );
  assert.equal(waited, 240000);
  const ended = (state: string) =>
    createMerchantArtworkUpload({ api: async () => ({ state, expiresAt }) }).resume(asset, () => {});
  await assert.rejects(ended('REJECTED'), { reason: 'inspection-rejected', status: 422 });
  await assert.rejects(ended('DELETED'), { reason: 'expired', status: 410 });
  const refused = createMerchantArtworkUpload({ api: async () => assert.fail('refused files are never admitted') });
  for (const [file, reason] of [
    [new File(['x'], 'logo.webp', { type: 'image/webp' }), 'file-format-rejected'],
    [new File([new Uint8Array(5242881)], 'huge.png', { type: 'image/png' }), 'file-size-rejected'],
    [new File([], 'empty.png', { type: 'image/png' }), 'file-size-rejected'],
  ] as const)
    await assert.rejects(
      refused.upload(file, () => {}),
      { reason },
    );
});
