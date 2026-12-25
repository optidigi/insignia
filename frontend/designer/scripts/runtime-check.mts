import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { DesignerEvent, DesignerState } from '../src/designer-state';
import type { CartReceipt, CartRequest, DesignerPorts, UploadRequest } from '../src/runtime';

const bundle = await build({
  stdin: {
    contents:
      'export * from "./src/designer-state"; export * from "./src/runtime"; export * from "./src/demo/local-runtime"; export * from "./src/config"; export * from "./src/shopify-variant-matrix"; export * from "./src/model"; export * from "./src/commit-failure"; export * from "./src/port-failure";',
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const temporary = await mkdtemp(join(tmpdir(), 'insignia-runtime-check-'));
after(() => rm(temporary, { recursive: true, force: true }));
const moduleFile = join(temporary, 'runtime.mjs');
await writeFile(moduleFile, bundle.outputFiles[0]!.text);
const {
  createDesignerState,
  hasDraftChanges,
  hasUnappliedDraft,
  productDesignEditRequiresConfirmation,
  designerReducer,
  createDesignerRuntime,
  canCommitDesign,
  configSchema,
  createProductModel,
  buildShopifyVariantMatrix,
  createLocalRuntime,
  commitFailure,
  commitFailureView,
  portFailure,
} = (await import(pathToFileURL(moduleFile).href)) as typeof import('../src/designer-state') &
  typeof import('../src/commit-failure') &
  typeof import('../src/port-failure') &
  typeof import('../src/runtime') &
  typeof import('../src/demo/local-runtime') &
  typeof import('../src/config') &
  typeof import('../src/shopify-variant-matrix') &
  typeof import('../src/model');
function ready() {
  return designerReducer(
    createDesignerState({
      rules: {
        positions: [
          {
            id: 'front',
            name: 'Front',
            price: 0,
            sizePrices: [0],
            view: 'front',
            dimensions: [10],
            methodIds: ['print'],
            x: 50,
            y: 50,
            width: 20,
          },
        ],
        colorIds: ['white'],
        sizeIds: ['s'],
        availableSizes: { white: ['s'] },
        maxQuantity: 100,
        deferablePositions: [],
      },
      view: 'front',
      color: 'white',
      prints: [{ id: 'front', artworkId: 'logo', method: 'print', size: 0 }],
      active: 'front',
      expanded: 'front',
      artworks: [{ id: 'logo', name: 'Logo', url: '/logo.svg', width: 30, height: 20 }],
      designerOpen: true,
    }),
    { type: 'quantity-entered', color: 'white', size: 's', value: 2 },
  );
}
function harness(
  ports: {
    review?: DesignerPorts['review'];
    artwork: { upload(file: File, request: UploadRequest): Promise<unknown> };
    cart: { commit(request: CartRequest): Promise<unknown> };
  },
  initial: DesignerState = ready(),
  options?: Parameters<typeof createDesignerRuntime>[3],
) {
  let state = designerReducer(initial, { type: 'step-selected', step: 2 });
  const dispatch = (event: DesignerEvent) => {
    state = designerReducer(state, event);
  };
  const runtime = createDesignerRuntime(ports as DesignerPorts, () => state, dispatch, options);
  return {
    runtime,
    dispatch,
    get state() {
      return state;
    },
  };
}
function delayed() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
/** White is ordered; black is on the list but not ordered. Front and back can be printed, and only the front is. */
function lookedElsewhere(quantities: Record<string, number> = { 'white:s': 4 }): DesignerState {
  const state = ready();
  const front = state.rules.positions[0]!;
  return {
    ...state,
    rules: {
      ...state.rules,
      positions: [front, { ...front, id: 'back', name: 'Back', view: 'back' }],
      colorIds: ['white', 'black', 'red'],
      availableSizes: { white: ['s'], black: ['s'], red: ['s'] },
    },
    quantities,
    colorRows: ['white', 'black', 'red'],
    color: 'black',
    view: 'back',
    step: 1,
  };
}
const receipt = (request: CartRequest): CartReceipt => ({
  kind: 'applied',
  requestId: request.requestId,
  designId: request.design.id,
  operation: request.operation,
  authority: 'local-preview',
});
test('commit waits for an applied receipt and prevents a second submission', async () => {
  const deferred = delayed();
  let calls = 0;
  let request!: CartRequest;
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error();
      },
    },
    cart: {
      commit: async (value) => {
        calls++;
        request = value;
        return deferred.promise;
      },
    },
  });
  const pending = app.runtime.commit();
  assert.equal(app.state.open, true);
  assert.equal(app.state.completion, null);
  assert.equal(app.state.commit.kind, 'pending');
  await app.runtime.commit();
  assert.equal(calls, 1);
  deferred.resolve(receipt(request));
  await pending;
  assert.equal(app.state.open, false);
  assert.equal(app.state.completion!.operation, 'added');
});

test('a rejected or malformed commit stays open and preserves the draft for retry', async () => {
  for (const commit of [
    async () => {
      throw new Error('offline');
    },
    async () => undefined,
    async (request: CartRequest) => ({ ...receipt(request), requestId: 'wrong' }),
  ]) {
    const app = harness({
      artwork: {
        upload: async () => {
          throw Error();
        },
      },
      cart: { commit },
    });
    const prints = structuredClone(app.state.prints);
    const quantities = { ...app.state.quantities };
    await app.runtime.commit();
    assert.equal(app.state.open, true);
    assert.equal(app.state.completion, null);
    assert.equal(app.state.commit.kind, 'failed');
    assert.deepEqual(app.state.prints, prints);
    assert.deepEqual(app.state.quantities, quantities);
  }
});

test('closing cancels an outstanding commit and ignores its later receipt even after reopen', async () => {
  const deferred = delayed();
  let request!: CartRequest;
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error();
      },
    },
    cart: {
      commit: async (value) => {
        request = value;
        return deferred.promise;
      },
    },
  });
  const pending = app.runtime.commit();
  app.runtime.cancel();
  app.dispatch({ type: 'product-return-requested' });
  app.dispatch({ type: 'designer-reopened' });
  assert.equal(request.signal.aborted, true);
  deferred.resolve(receipt(request));
  await pending;
  assert.equal(app.state.open, true);
  assert.equal(app.state.completion, null);
  const late = designerReducer(app.state, {
    type: 'cart-commit-succeeded',
    requestId: request.requestId,
    receipt: receipt(request),
  });
  assert.equal(late, app.state, 'the reducer separately rejects results after cancellation');
});

test('an old completion cannot finish a newer commit', async () => {
  const first = delayed();
  const second = delayed();
  const requests: CartRequest[] = [];
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error();
      },
    },
    cart: {
      commit: async (request) => {
        requests.push(request);
        return requests.length === 1 ? first.promise : second.promise;
      },
    },
  });
  const pendingFirst = app.runtime.commit();
  app.runtime.cancelCommit();
  const pendingSecond = app.runtime.commit();
  first.resolve(receipt(requests[0]));
  await pendingFirst;
  assert.equal(
    (app.state.commit as Extract<DesignerState['commit'], { kind: 'pending' }>).requestId,
    requests[1].requestId,
  );
  assert.equal(app.state.completion, null);
  second.resolve(receipt(requests[1]));
  await pendingSecond;
  assert.equal(app.state.completion!.requestId, requests[1].requestId);
});

test('local add and edit update the host-owned snapshots without putting a cart in editor state', async () => {
  const local = createLocalRuntime();
  const app = harness(local.ports);
  assert.equal('cart' in app.state, false);
  await app.runtime.commit();
  const first = local.savedDesigns()[0];
  assert.equal(first.quantities['white:s'], 2);
  assert.equal(app.state.completion!.authority, 'local-preview');
  app.dispatch({ type: 'product-design-edit-requested', design: first });
  app.dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  app.dispatch({ type: 'step-selected', step: 2 });
  await app.runtime.commit();
  assert.equal(local.savedDesigns().length, 1);
  assert.equal(local.savedDesigns()[0].id, first.id);
  assert.equal(local.savedDesigns()[0].quantities['white:s'], 3);
  assert.equal(first.quantities['white:s'], 2);
  assert.equal(app.state.completion!.operation, 'updated');
  app.dispatch({
    type: 'product-design-edit-requested',
    design: local.savedDesigns()[0],
  });
  app.dispatch({ type: 'step-selected', step: 2 });
  await app.runtime.commit();
  assert.equal(app.state.completion, null, 'an unchanged edit cannot add or update again');
});

test('the deterministic local failure adapter cannot produce a saved design or completion', async () => {
  const local = createLocalRuntime({ failCommit: true });
  const app = harness(local.ports);
  await app.runtime.commit();
  assert.equal(app.state.commit.kind, 'failed');
  assert.equal(app.state.open, true);
  assert.equal(app.state.completion, null);
  assert.deepEqual(local.savedDesigns(), []);
});

test('a canceled upload aborts its port and ignores late artwork', async () => {
  const deferred = delayed();
  let request!: UploadRequest;
  const app = harness({
    artwork: {
      upload: async (_file, value) => {
        request = value;
        return deferred.promise;
      },
    },
    cart: {
      commit: async () => {
        throw Error();
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const pending = app.runtime.upload(new File(['test'], 'new.png', { type: 'image/png' }), 'front');
  assert.equal(app.state.upload.kind, 'reading');
  app.runtime.cancelUpload();
  app.dispatch({ type: 'modal-closed' });
  deferred.resolve({
    id: 'late',
    name: 'new.png',
    url: '/new.png',
    width: 10,
    height: 10,
  });
  await pending;
  assert.equal(request.signal.aborted, true);
  assert.equal(app.state.artworks.length, 1);
  assert.equal(app.state.prints[0].artworkId, 'logo');
});

test('upload through an injected port applies artwork and a newer rejected file retires an older read', async () => {
  const deferred = delayed();
  let calls = 0;
  const artwork = { id: 'new', name: 'new.png', url: '/new.png', width: 10, height: 10 };
  const app = harness({
    artwork: {
      upload: async () => {
        calls++;
        return calls === 1 ? artwork : deferred.promise;
      },
    },
    cart: {
      commit: async () => {
        throw Error();
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  await app.runtime.upload(new File(['test'], 'new.png', { type: 'image/png' }), 'front');
  assert.equal(app.state.prints[0].artworkId, 'new');
  assert.equal(app.state.modal.kind, 'closed');
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const older = app.runtime.upload(new File(['test'], 'older.png', { type: 'image/png' }), 'front');
  await app.runtime.upload(new File(['test'], 'wrong.txt', { type: 'text/plain' }), 'front');
  deferred.resolve({ ...artwork, id: 'older' });
  await older;
  assert.equal(app.state.upload.kind, 'failed');
  assert.equal(app.state.prints[0].artworkId, 'new');
  assert.equal(calls, 2);
});

test('the per-visitor session limit fails the upload with its own reason and the server wait (#348)', async () => {
  const failWith = async (error: unknown) => {
    const app = harness({
      artwork: {
        upload: async (_file, request) => {
          request.onProgress?.('uploading');
          throw error;
        },
      },
      cart: {
        commit: async () => {
          throw Error();
        },
      },
    });
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    await app.runtime.upload(new File(['test'], 'new.png', { type: 'image/png' }), 'front');
    return app.state.upload;
  };
  const limited = Object.assign(new Error('Customization request could not be completed.'), {
    status: 429,
    code: 'SESSION_RATE_LIMITED',
    retryAfter: 1500,
  });
  const { token: _token, ...failed } = (await failWith(limited)) as { token?: number };
  assert.deepEqual(failed, {
    kind: 'failed',
    target: 'front',
    reason: 'session-limited',
    retryAfterSeconds: 1500,
    fileName: 'new.png',
  });
  // The owner's upload quota is a different limit, with its own reason and wait (#337).
  const quota = (await failWith(
    Object.assign(new Error('quota'), { status: 429, code: 'RATE_LIMITED', retryAfter: 60 }),
  )) as {
    reason?: string;
    retryAfterSeconds?: number;
  };
  assert.equal(quota.reason, 'rate-limited');
  assert.equal(quota.retryAfterSeconds, 60);
});

test('retrying an unchanged snapshot reuses its idempotency key and design identity, with a fresh UI request ID', async () => {
  const requests: CartRequest[] = [];
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error();
      },
    },
    cart: {
      commit: async (request) => {
        requests.push(request);
        if (requests.length === 1) throw new Error('response lost');
        return receipt(request);
      },
    },
  });
  await app.runtime.commit();
  await app.runtime.commit();
  assert.notEqual(requests[0].requestId, requests[1].requestId);
  assert.equal(requests[0].idempotencyKey, requests[1].idempotencyKey);
  assert.equal(requests[0].design.id, requests[1].design.id);
});

test('the local host applies an identical transport retry only once', async () => {
  const local = createLocalRuntime();
  const request = {
    requestId: 'first',
    idempotencyKey: 'same-attempt',
    design: { id: 'one', prints: ready().prints, quantities: { 'white:s': 2 } },
    artworks: ready().artworks,
    operation: 'added' as const,
    signal: new AbortController().signal,
  };
  await local.ports.cart.commit(request);
  const repeated = await local.ports.cart.commit({ ...request, requestId: 'retry' });
  assert.equal(repeated.requestId, 'retry');
  assert.equal(local.savedDesigns().length, 1);
});

test('the core can bundle without a local host, fixture catalog or browser-upload implementation', async () => {
  const isolated = await build({
    entryPoints: [fileURLToPath(new URL('../src/designer.tsx', import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'unused',
    format: 'esm',
    platform: 'browser',
    treeShaking: true,
  });
  const inputs = Object.keys(isolated.metafile.inputs);
  assert.equal(
    inputs.some((path) => /(?:\/demo\/|scenario-catalog|scenarios\/|storefront-host-preview|preview-shell)/.test(path)),
    false,
  );
  const javascript = isolated.outputFiles.find((file) => file.path.endsWith('.js'))!.text;
  assert.doesNotMatch(javascript, /Shopify host preview|simulated host result|North outdoor club|FileReader/);
});

test('a separately started identical new design gets its own host identity and application', async () => {
  const local = createLocalRuntime();
  const app = harness(local.ports);
  const originalPrint = structuredClone(app.state.prints[0]);
  await app.runtime.commit();
  const firstId = local.savedDesigns()[0].id;
  app.dispatch({ type: 'new-design-requested' });
  app.dispatch({ type: 'designer-reopened' });
  app.dispatch({ type: 'position-added', print: originalPrint });
  app.dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 2 });
  app.dispatch({ type: 'step-selected', step: 2 });
  await app.runtime.commit();
  assert.equal(local.savedDesigns().length, 2);
  assert.notEqual(local.savedDesigns()[1].id, firstId);
});

function matrixReady() {
  const state = ready();
  return {
    ...state,
    rules: {
      ...state.rules,
      sizeIds: ['s', 'm', 'l'],
      // This stale local list must never override Shopify cells.
      availableSizes: { white: ['s', 'm', 'l'] },
      variantMatrix: [
        { rowId: 'white', columnId: 's', variantId: '9007199254740993123', available: true },
        { rowId: 'white', columnId: 'm', variantId: '1002', available: false },
      ],
    },
  };
}

test('exact cells reject unavailable and absent quantities, including stale saved values', () => {
  const state = matrixReady();
  for (const size of ['m', 'l']) {
    assert.equal(designerReducer(state, { type: 'quantity-entered', color: 'white', size, value: 1 }), state);
    const stale = { ...state, step: 2 as const, quantities: { 'white:s': 2, [`white:${size}`]: 1 } };
    assert.equal(canCommitDesign(stale), false);
  }
  assert.equal(canCommitDesign({ ...state, step: 2 as const, quantities: { 'white:s': 2, 'invented:key': 1 } }), false);
  const missingAvailability = { ...state, rules: { ...state.rules, variantMatrix: undefined, availableSizes: {} } };
  assert.equal(
    designerReducer(missingAvailability, { type: 'quantity-entered', color: 'white', size: 's', value: 1 }),
    missingAvailability,
  );
});

test('runtime derives raw Shopify identities from current configured cells on every commit', async () => {
  const requests: CartRequest[] = [];
  const local = createLocalRuntime();
  const app = harness(
    {
      ...local.ports,
      cart: {
        commit: async (request) => {
          requests.push(request);
          return local.ports.cart.commit(request);
        },
      },
    },
    matrixReady(),
  );
  await app.runtime.commit();
  assert.deepEqual(requests[0].design.variants, [{ variantId: '9007199254740993123', quantity: 2 }]);
  assert.deepEqual(local.savedDesigns()[0].variants, requests[0].design.variants);
  const stale = { ...local.savedDesigns()[0], variants: [{ variantId: 'invented', quantity: 99 }] };
  app.dispatch({ type: 'product-design-edit-requested', design: stale });
  app.dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  app.dispatch({ type: 'step-selected', step: 2 });
  await app.runtime.commit();
  assert.deepEqual(requests[1].design.variants, [{ variantId: '9007199254740993123', quantity: 3 }]);
});

test('reducer commit snapshots ignore supplied quantities, prints and invented Shopify identities', () => {
  const state: DesignerState = { ...matrixReady(), step: 2 };
  const next = designerReducer(state, {
    type: 'cart-commit-requested',
    requestId: 'request',
    design: {
      id: 'design',
      prints: [],
      quantities: { 'white:m': 99 },
      variants: [{ variantId: 'invented', quantity: 99 }],
    },
  });
  assert.equal(next.commit.kind, 'pending');
  assert.deepEqual(next.commit.design.quantities, { 'white:s': 2 });
  assert.deepEqual(next.commit.design.prints, state.prints);
  assert.deepEqual(next.commit.design.variants, [{ variantId: '9007199254740993123', quantity: 2 }]);
});

test('a demo without Shopify identities cannot accept a Shopify cart receipt', async () => {
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error();
      },
    },
    cart: {
      commit: async (request: CartRequest) => ({ ...receipt(request), authority: 'shopify' }),
    },
  });
  await app.runtime.commit();
  assert.equal(app.state.commit.kind, 'failed');
  assert.equal(app.state.completion, null);
  assert.equal(app.state.open, true);
});

test('validated product configuration carries its selected exact cell through the cart port', async () => {
  const source = {
    variants: [
      {
        id: '1001',
        label: 'Supplier text / never split',
        available: true,
        selectedOptions: [
          { name: 'Material', value: 'Cotton / cotton blend' },
          { name: 'Pack', value: '10' },
        ],
      },
      {
        id: '1002',
        label: 'Something else',
        available: false,
        selectedOptions: [
          { name: 'Material', value: 'Cotton / cotton blend' },
          { name: 'Pack', value: '20' },
        ],
      },
    ],
  };
  const matrix = buildShopifyVariantMatrix(source);
  assert.equal(matrix.status, 'ready');
  const base = JSON.parse(await readFile(new URL('../src/scenarios/classic.json', import.meta.url), 'utf8'));
  const config = configSchema.parse({
    ...base,
    preview: 'illustration',
    colors: matrix.colors,
    sizes: matrix.sizes,
    variantMatrix: matrix.variantMatrix,
    optionPresentation: matrix.optionPresentation,
  });
  const position = config.positions[0];
  const model = createProductModel(config);
  const initial = createDesignerState({
    rules: {
      positions: config.positions,
      colorIds: config.colors.map((row) => row.id),
      sizeIds: config.sizes.map((column) => column.id),
      availableSizes: Object.fromEntries(config.colors.map((row) => [row.id, row.availableSizeIds])),
      variantMatrix: config.variantMatrix,
      maxQuantity: config.maxQuantity,
      deferablePositions: [],
    },
    view: config.views[0].id,
    color: config.colors[0].id,
    prints: [{ ...model.initialPrint(position.id), artworkId: 'logo' }],
    active: position.id,
    expanded: position.id,
    artworks: ready().artworks,
    designerOpen: true,
  });
  const selected = config.variantMatrix!.find((cell) => cell.variantId === '1001');
  const populated = designerReducer(initial, {
    type: 'quantity-entered',
    color: selected!.rowId,
    size: selected!.columnId,
    value: 7,
  });
  let request!: CartRequest;
  const app = harness(
    {
      artwork: {
        upload: async () => {
          throw Error();
        },
      },
      cart: {
        commit: async (value) => {
          request = value;
          return { ...receipt(value), authority: 'shopify' };
        },
      },
    },
    populated,
  );
  await app.runtime.commit();
  assert.deepEqual(request.design.quantities, { [`${selected!.rowId}:${selected!.columnId}`]: 7 });
  assert.deepEqual(request.design.variants, [{ variantId: source.variants[0].id, quantity: 7 }]);
  assert.equal(app.state.completion!.authority, 'shopify');
  assert.equal(app.state.open, true, 'verified completion retains the original editor');
  assert.equal(canCommitDesign(app.state), false);
});

test('real quote preparation preserves the draft, issues no cart effect, and final consent reuses the prepared identity', async () => {
  const requests: CartRequest[] = [];
  let release: (() => void) | undefined;
  let cartWrites = 0;
  let state = designerReducer(ready(), { type: 'step-selected', step: 2 });
  const ports: DesignerPorts = {
    artwork: {
      upload: async () => {
        throw new Error('unused');
      },
    },
    review: {
      prepare: async (request) => {
        requests.push(request);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    },
    cart: {
      commit: async (request) => {
        cartWrites++;
        requests.push(request);
        return {
          kind: 'applied',
          requestId: request.requestId,
          designId: request.design.id,
          operation: request.operation,
          authority: 'local-preview',
        };
      },
    },
  };
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  const before = structuredClone(state.prints);
  const preparing = runtime.commit(true);
  assert.equal(state.commit.kind, 'preparing');
  assert.equal(runtime.reviewing, true);
  state = designerReducer(state, { type: 'step-selected', step: 1 });
  assert.equal(state.step, 1, 'quote preparation must not trap navigation');
  assert.equal(cartWrites, 0);
  assert(release);
  release();
  await preparing;
  assert.equal(state.commit.kind, 'idle');
  assert.equal(state.open, true);
  assert.deepEqual(state.prints, before);
  state = designerReducer(state, { type: 'step-selected', step: 2 });
  await runtime.commit();
  assert.equal(cartWrites, 1);
  assert.equal(requests[0]?.idempotencyKey, requests[1]?.idempotencyKey);
  assert.equal(requests[0]?.design.id, requests[1]?.design.id);
  assert.equal(state.open, false);
});

test('quantity-step preparation is reused on Review and changed intent cancels stale preparation', async () => {
  let state = designerReducer(ready(), { type: 'step-selected', step: 1 });
  const pending: { request: CartRequest; finish: () => void }[] = [];
  const runtime = createDesignerRuntime(
    {
      artwork: {
        upload: async () => {
          throw Error('unused');
        },
      },
      cart: {
        commit: async () => {
          throw Error('no purchase during preparation');
        },
      },
      review: { prepare: (request) => new Promise<void>((finish) => pending.push({ request, finish })) },
    },
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  const first = runtime.commit(true);
  assert.equal(state.commit.kind, 'preparing');
  assert.equal(state.step, 1);
  assert.equal(runtime.reviewIntentId, pending[0]?.request.idempotencyKey);
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  assert.equal(runtime.reviewIntentId, undefined, 'retired intent cannot own partial review data');
  runtime.cancelPreparation();
  assert.equal(pending[0]?.request.signal.aborted, true);
  const second = runtime.commit(true);
  assert.equal(pending[1]?.request.design.quantities['white:s'], 3);
  pending[0]?.finish();
  await first;
  assert.equal(runtime.prepared, false, 'late old result cannot qualify new quantities');
  pending[1]?.finish();
  await second;
  assert.equal(runtime.prepared, true);
  state = designerReducer(state, { type: 'step-selected', step: 2 });
  await runtime.commit(true);
  assert.equal(pending.length, 2, 'entering Review reuses the settled quantity-step quote');
});

test('returning to an older intent after replacing its review prepares a matching attempt again', async () => {
  let state = designerReducer(ready(), { type: 'step-selected', step: 1 });
  const requests: CartRequest[] = [];
  const releases: (() => void)[] = [];
  const runtime = createDesignerRuntime(
    {
      artwork: {
        upload: async () => {
          throw Error('unused');
        },
      },
      cart: {
        commit: async () => {
          throw Error('no cart write');
        },
      },
      review: {
        prepare: (request) => {
          requests.push(request);
          return new Promise<void>((resolve) => releases.push(resolve));
        },
      },
    },
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  const first = runtime.commit(true);
  releases[0]?.();
  await first;
  assert.equal(runtime.prepared, true);
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  const second = runtime.commit(true);
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 2 });
  runtime.cancelPreparation();
  assert.equal(runtime.prepared, false, 'the previous displayed proposal no longer owns the current attempt');
  const third = runtime.commit(true);
  releases[1]?.();
  releases[2]?.();
  await Promise.all([second, third]);
  assert.equal(requests.length, 3);
  assert.notEqual(requests[0]?.idempotencyKey, requests[2]?.idempotencyKey);
  assert.equal(runtime.prepared, true);
});

test('restored cart review can reauthorize unchanged choices without inventing dirty production edits', async () => {
  const original = ready();
  const saved = { id: 'existing-cart-design', prints: original.prints, quantities: { 'white:s': 2 } };
  const restored = createDesignerState({
    rules: original.rules,
    view: original.view,
    color: original.color,
    prints: original.prints,
    active: original.active,
    expanded: original.expanded,
    artworks: original.artworks,
    designerOpen: true,
    initialDesign: saved,
    requiresCartReview: true,
  });
  const h = harness(
    {
      artwork: {
        upload: async () => {
          throw new Error('unused');
        },
      },
      cart: {
        commit: async (request) => ({
          kind: 'applied',
          requestId: request.requestId,
          designId: request.design.id,
          operation: request.operation,
          authority: 'local-preview',
        }),
      },
    },
    restored,
  );
  assert.equal(canCommitDesign(h.state), true);
  assert.deepEqual(h.state.prints, saved.prints);
  await h.runtime.commit();
  assert.equal(h.state.requiresCartReview, false);
});

test('post-order reuse of existing artwork waits for the attachment port and never duplicates local artwork identity', async () => {
  const initial = ready();
  const sourcePosition = initial.rules.positions[0];
  assert(sourcePosition);
  let state = createDesignerState({
    rules: { ...initial.rules, positions: [sourcePosition, { ...sourcePosition, id: 'back', name: 'Back' }] },
    view: initial.view,
    color: initial.color,
    prints: [...initial.prints, { id: 'back', method: 'print', size: 0, artworkId: null }],
    active: 'back',
    expanded: 'back',
    artworks: initial.artworks,
    designerOpen: true,
  });
  state = designerReducer(state, { type: 'modal-opened', modal: { kind: 'artwork', positionId: 'back' } });
  let settle: ((artwork: (typeof initial.artworks)[number]) => void) | undefined;
  const ports: DesignerPorts = {
    artwork: {
      upload: async () => {
        throw new Error('unused');
      },
      apply: async (_artwork, request) => {
        assert.equal(request.target, 'back');
        return new Promise((resolve) => {
          settle = resolve;
        });
      },
    },
    cart: {
      commit: async () => {
        throw new Error('unused');
      },
    },
  };
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  const applying = runtime.apply('logo', 'back');
  assert.equal(state.upload.kind, 'reading');
  assert.equal(state.prints.find((print) => print.id === 'back')?.artworkId, null);
  assert(settle);
  const artwork = initial.artworks[0];
  assert(artwork);
  settle(artwork);
  await applying;
  assert.equal(state.prints.find((print) => print.id === 'back')?.artworkId, 'logo');
  assert.equal(state.artworks.filter((artwork) => artwork.id === 'logo').length, 1);
  assert.equal(state.modal.kind, 'closed');
});

test('production choices keep existing default-first semantics and restored values through pending failure/retry', async () => {
  const original = ready(),
    rules = { ...original.rules, productionOptions: [{ id: 'packing', valueIds: ['plain', 'gift'] }] };
  const make = (initialDesign?: import('../src/model').Design) =>
    createDesignerState({
      rules,
      view: original.view,
      color: original.color,
      prints: original.prints,
      active: original.active,
      expanded: original.expanded,
      artworks: original.artworks,
      designerOpen: true,
      ...(initialDesign ? { initialDesign, requiresCartReview: true } : {}),
    });
  assert.deepEqual(make().productionChoices, { packing: 'plain' });
  const saved = {
    id: 'saved',
    prints: original.prints,
    quantities: { 'white:s': 2 },
    options: [{ optionId: 'packing', valueId: 'gift' }],
  };
  let restored = designerReducer(make(saved), { type: 'step-selected', step: 2 });
  assert.deepEqual(restored.productionChoices, { packing: 'gift' });
  assert.equal(canCommitDesign(restored), true);
  assert.equal(
    designerReducer(restored, { type: 'production-option-selected', optionId: 'packing', valueId: 'unknown' }),
    restored,
  );
  restored = designerReducer(restored, { type: 'production-option-selected', optionId: 'packing', valueId: '' });
  assert.equal(canCommitDesign(restored), false);
  restored = designerReducer(restored, { type: 'production-option-selected', optionId: 'packing', valueId: 'gift' });
  const requests: CartRequest[] = [];
  let release: (() => void) | undefined;
  const h = harness(
    {
      artwork: {
        upload: async () => {
          throw Error('unused');
        },
      },
      cart: {
        commit: async (request) => {
          requests.push(request);
          if (requests.length === 1) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            throw Error('lost response');
          }
          return {
            kind: 'applied',
            requestId: request.requestId,
            designId: request.design.id,
            operation: request.operation,
            authority: 'shopify',
          };
        },
      },
    },
    restored,
  );
  const pending = h.runtime.commit();
  assert.deepEqual(h.state.productionChoices, { packing: 'gift' });
  const locked = designerReducer(h.state, {
    type: 'production-option-selected',
    optionId: 'packing',
    valueId: 'plain',
  });
  assert.equal(locked, h.state);
  assert(release);
  release();
  await pending;
  assert.deepEqual(h.state.productionChoices, { packing: 'gift' });
  await h.runtime.commit();
  assert.equal(requests[0]?.idempotencyKey, requests[1]?.idempotencyKey);
  assert.deepEqual(
    requests.map((request) => request.design.options),
    [saved.options, saved.options],
  );
});

test('changing only a production choice after failure creates a distinct attempt without repurposing the old request', async () => {
  const initial = ready();
  initial.rules = { ...initial.rules, productionOptions: [{ id: 'packing', valueIds: ['plain', 'gift'] }] };
  initial.productionChoices = { packing: 'plain' };
  const requests: CartRequest[] = [];
  const h = harness(
    {
      artwork: {
        upload: async () => {
          throw Error('unused');
        },
      },
      cart: {
        commit: async (request) => {
          requests.push(request);
          throw Error('application failed');
        },
      },
    },
    initial,
  );
  await h.runtime.commit();
  h.dispatch({ type: 'production-option-selected', optionId: 'packing', valueId: 'gift' });
  await h.runtime.commit();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0]?.idempotencyKey, requests[1]?.idempotencyKey);
  assert.deepEqual(requests[0]?.design.options, [{ optionId: 'packing', valueId: 'plain' }]);
  assert.deepEqual(requests[1]?.design.options, [{ optionId: 'packing', valueId: 'gift' }]);
});

test('preview renewal updates media without changing intent or dialogs, and terminal loss never revives artwork', async () => {
  let state = ready();
  const expiresAt = new Date(Date.now() + 1000).toISOString();
  state.artworks = state.artworks.map((artwork) => ({ ...artwork, previewExpiresAt: expiresAt }));
  const prints = structuredClone(state.prints),
    quantities = structuredClone(state.quantities);
  const ports: DesignerPorts = {
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
      renew: async (artwork) => ({
        ...artwork,
        url: '/renewed.png',
        previewExpiresAt: new Date(Date.now() + 60000).toISOString(),
      }),
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  };
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  await runtime.renew(state.artworks[0]!);
  assert.equal(state.artworks[0]?.url, '/renewed.png');
  assert.deepEqual(state.prints, prints);
  assert.deepEqual(state.quantities, quantities);
  ports.artwork.renew = async () => {
    throw Object.assign(Error('gone'), { status: 410 });
  };
  await runtime.renew(state.artworks[0]!);
  assert.equal(state.artworks.length, 0);
  assert.deepEqual(state.prints, prints);
});

/** One expired artwork preview whose renewals answer from a list: an error status, a network failure, or a fresh URL. */
function expiredPreview(answers: ('network' | 'fresh' | { status: number; retryAfter?: number })[]) {
  let state = ready();
  state.artworks = state.artworks.map((artwork) => ({
    ...artwork,
    previewExpiresAt: new Date(Date.now() - 1).toISOString(),
  }));
  const requests: UploadRequest[] = [];
  const dispatch = (event: DesignerEvent) => {
    state = designerReducer(state, event);
  };
  const runtime = createDesignerRuntime(
    {
      artwork: {
        upload: async () => {
          throw Error('unused');
        },
        renew: async (artwork, request) => {
          requests.push(request);
          const answer = answers[requests.length - 1] ?? 'network';
          if (answer === 'network') throw TypeError('Failed to fetch');
          if (answer !== 'fresh') throw Object.assign(Error('refused'), answer);
          return { ...artwork, url: '/renewed.png', previewExpiresAt: new Date(Date.now() + 300_000).toISOString() };
        },
      },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    },
    () => state,
    dispatch,
  );
  return {
    runtime,
    requests,
    dispatch,
    get artwork() {
      return state.artworks[0];
    },
  };
}
const settle = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

test('an expired preview returns by itself after a transient renewal failure, with a bounded number of requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-18T12:00:00Z') });
  const recovering = expiredPreview(['network', { status: 503 }, 'fresh']);
  const renewed = recovering.runtime.renew(recovering.artwork!);
  await settle();
  assert.equal(recovering.requests.length, 1);
  assert.equal(recovering.artwork?.url, '', 'the expired URL is not shown meanwhile');
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(recovering.requests.length, 1, 'a failure is not retried at once');
  t.mock.timers.tick(60_000);
  await settle();
  t.mock.timers.tick(60_000);
  assert.equal(await renewed, true);
  assert.equal(recovering.requests.length, 3);
  assert.equal(recovering.artwork?.url, '/renewed.png');

  const offline = expiredPreview([]);
  const abandoned = offline.runtime.renew(offline.artwork!);
  for (let minute = 0; minute < 30; minute++) {
    await settle();
    t.mock.timers.tick(60_000);
  }
  assert.equal(await abandoned, false);
  assert.equal(offline.requests.length, 4);
  assert.equal(offline.artwork?.url, '', 'the artwork itself is kept');
});

test('a preview renewal stops at a final refusal, a long rate limit, a replaced preview and a closed Designer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-18T12:00:00Z') });
  const elapse = async () => {
    for (let minute = 0; minute < 5; minute++) {
      await settle();
      t.mock.timers.tick(60_000);
    }
  };
  for (const status of [403, 404, 410]) {
    const gone = expiredPreview(['network', { status }, 'fresh']);
    const renewed = gone.runtime.renew(gone.artwork!);
    await elapse();
    assert.equal(await renewed, false);
    assert.equal(gone.requests.length, 2);
    assert.equal(gone.artwork, undefined);
  }
  const limited = expiredPreview([{ status: 429, retryAfter: 3600 }, 'fresh']);
  const refused = limited.runtime.renew(limited.artwork!);
  await elapse();
  assert.equal(await refused, false);
  assert.equal(limited.requests.length, 1);

  const replaced = expiredPreview(['network', 'fresh']);
  const superseded = replaced.runtime.renew(replaced.artwork!);
  await settle();
  const current = {
    ...replaced.artwork!,
    url: '/picked-again.png',
    previewExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  replaced.dispatch({
    type: 'artwork-preview-refreshed',
    artwork: current,
    expectedExpiry: replaced.artwork!.previewExpiresAt,
  });
  await elapse();
  assert.equal(await superseded, false);
  assert.equal(replaced.requests.length, 1);
  assert.equal(replaced.artwork?.url, '/picked-again.png');

  const closed = expiredPreview(['network', 'fresh']);
  const canceled = closed.runtime.renew(closed.artwork!);
  await settle();
  closed.runtime.cancel();
  assert.equal(await canceled, false);
  await elapse();
  assert.equal(closed.requests.length, 1);
});

test('required quote review is not edited content and same-design editing never discards a draft', () => {
  let state = ready();
  state = {
    ...state,
    editing: 'saved',
    requiresCartReview: true,
    baseline: {
      id: 'saved',
      prints: structuredClone(state.prints),
      quantities: structuredClone(state.quantities),
      variants: [],
    },
  };
  assert.equal(hasDraftChanges(state), false);
  assert.equal(hasUnappliedDraft(state), true);
  assert.equal(productDesignEditRequiresConfirmation(state, 'other'), false);
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  assert.equal(hasDraftChanges(state), true);
  assert.equal(productDesignEditRequiresConfirmation(state, 'other'), true);
  assert.equal(productDesignEditRequiresConfirmation(state, 'saved'), false);
});

test('upload progress keeps selected intent unchanged and cancelled progress cannot revive an upload', async () => {
  const deferred = delayed();
  let request: UploadRequest | undefined;
  const app = harness({
    artwork: {
      upload: async (_file, next) => {
        request = next;
        return deferred.promise;
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  app.dispatch({ type: 'step-selected', step: 0 });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const before = structuredClone(app.state.prints);
  const pending = app.runtime.upload(new File(['image'], 'progress.png', { type: 'image/png' }), 'front');
  assert(request);
  request.onProgress?.('uploading');
  assert.equal(app.state.upload.kind === 'reading' && app.state.upload.phase, 'uploading');
  request.onProgress?.('processing');
  assert.equal(app.state.upload.kind === 'reading' && app.state.upload.phase, 'processing');
  assert.deepEqual(app.state.prints, before);
  app.runtime.cancelUpload();
  app.dispatch({ type: 'modal-closed' });
  const cancelled = app.state;
  request.onProgress?.('uploading');
  deferred.resolve({ id: 'late', name: 'late.png', url: '/late.png', width: 1, height: 1 });
  await pending;
  assert.equal(app.state, cancelled);
});

for (const [phase, status, reason] of [
  ['uploading', 503, 'upload-failed'],
  ['processing', 503, 'processing-failed'],
  ['processing', 422, 'inspection-rejected'],
  ['processing', 410, 'artwork-expired'],
] as const)
  test(`real upload failure reports ${reason} without applying unverified artwork`, async () => {
    const app = harness({
      artwork: {
        upload: async (_file, request) => {
          request.onProgress?.(phase);
          throw Object.assign(Error('private provider detail'), { status });
        },
      },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    });
    app.dispatch({ type: 'step-selected', step: 0 });
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    const before = structuredClone(app.state.prints);
    await app.runtime.upload(new File(['image'], 'failure.png', { type: 'image/png' }), 'front');
    assert.equal(app.state.upload.kind === 'failed' && app.state.upload.reason, reason);
    assert.deepEqual(app.state.prints, before);
    assert.equal(app.state.modal.kind, 'artwork');
  });

test('an upload rejected for its pixel size or decode memory reports its own reason only for that 422 (#445)', async () => {
  for (const [error, reason] of [
    [{ status: 422, reason: 'DIMENSIONS_TOO_LARGE' }, 'dimensions-too-large'],
    [{ status: 422, reason: 'TOO_LARGE_TO_PROCESS' }, 'too-large-to-process'],
    [{ status: 422, reason: 'SOMETHING_ELSE' }, 'inspection-rejected'],
    [{ status: 422 }, 'inspection-rejected'],
    // Only a processing rejection is about the image; a 503 never says it is too large.
    [{ status: 503, reason: 'DIMENSIONS_TOO_LARGE' }, 'processing-failed'],
    [{ status: 503, reason: 'TOO_LARGE_TO_PROCESS' }, 'processing-failed'],
  ] as const) {
    const app = harness({
      artwork: {
        upload: async (_file, request) => {
          request.onProgress?.('processing');
          throw Object.assign(Error('private provider detail'), error);
        },
      },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    });
    app.dispatch({ type: 'step-selected', step: 0 });
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    await app.runtime.upload(new File(['image'], 'huge.png', { type: 'image/png' }), 'front');
    assert.equal(app.state.upload.kind === 'failed' && app.state.upload.reason, reason, JSON.stringify(error));
    assert.equal(app.state.modal.kind, 'artwork');
  }
});

test('restored unpurchased edits compare against accepted cart intent, and reverting removes only the dirty warning', () => {
  const original = ready();
  const baseline = {
    id: 'restored',
    prints: structuredClone(original.prints),
    quantities: structuredClone(original.quantities),
    variants: [],
  };
  let state = createDesignerState({
    rules: original.rules,
    view: original.view,
    color: original.color,
    prints: original.prints,
    active: original.active,
    expanded: original.expanded,
    artworks: original.artworks,
    designerOpen: true,
    requiresCartReview: true,
    initialDesign: { ...baseline, quantities: { 'white:s': 4 } },
    initialBaseline: baseline,
  });
  assert.equal(hasDraftChanges(state), true);
  assert.equal(productDesignEditRequiresConfirmation(state, 'other'), true);
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 2 });
  assert.equal(hasDraftChanges(state), false);
  assert.equal(productDesignEditRequiresConfirmation(state, 'other'), false);
  assert.equal(hasUnappliedDraft(state), true);
});

test('terminal decline retires only the failed attempt; unchanged intent needs fresh preparation and separate consent', async () => {
  const requests: CartRequest[] = [];
  const preparations: CartRequest[] = [];
  const h = harness({
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
    },
    review: {
      prepare: async (request) => {
        preparations.push(request);
      },
    },
    cart: {
      commit: async (request) => {
        requests.push(request);
        throw Object.assign(Error('declined'), { acceptanceOutcome: 'declined' });
      },
    },
  });
  await h.runtime.commit(true);
  await h.runtime.commit();
  const artworks = structuredClone(h.state.artworks);
  await h.runtime.commit(true);
  assert.equal(preparations.length, 2);
  assert.notEqual(preparations[1]?.idempotencyKey, requests[0]?.idempotencyKey);
  assert.equal(requests.length, 1);
  assert.deepEqual(h.state.artworks, artworks);
  await h.runtime.commit();
  assert.equal(requests[1]?.idempotencyKey, preparations[1]?.idempotencyKey);
});

test('a definite cart refusal shows its own message and lets Review prepare again', async () => {
  const preparations: CartRequest[] = [];
  let refusal: Record<string, unknown> = { cartRejected: true, stock: true, detail: 'Only 2 left.' };
  const h = harness({
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
    },
    review: {
      prepare: async (request) => {
        preparations.push(request);
      },
    },
    cart: {
      commit: async () => {
        throw Object.assign(Error('refused'), refusal);
      },
    },
  });
  await h.runtime.commit(true);
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, {
    kind: 'failed',
    cause: 'cart-rejected-stock',
    preparation: false,
    detail: 'Only 2 left.',
  });
  // A refusal that is not about stock keeps neutral wording (NB3).
  refusal = { cartRejected: true, stock: false };
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, { kind: 'failed', cause: 'cart-rejected', preparation: false });
  // An undone add never shows Shopify's words, even if a detail travels with it.
  refusal = {
    cartRejected: true,
    stock: true,
    undone: 'stock',
    detail: 'Only 50 items were added to your cart due to availability.',
  };
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, { kind: 'failed', cause: 'cart-undone-stock', preparation: false });
  refusal = { cartRejected: true, stock: false, undone: 'unconfirmed' };
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, { kind: 'failed', cause: 'cart-unconfirmed', preparation: false });
  await h.runtime.commit(true);
  assert.equal(preparations.length, 2, 'Review is not a no-op after a refusal');
});

test('late declined response from a canceled commit cannot retire the resumed attempt', async () => {
  let reject!: (error: Error) => void;
  const requests: CartRequest[] = [];
  const h = harness({
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
    },
    cart: {
      commit: async (request) => {
        requests.push(request);
        if (requests.length === 1)
          return new Promise((_resolve, no) => {
            reject = no;
          });
        throw Error('unknown');
      },
    },
  });
  const first = h.runtime.commit();
  h.runtime.cancel();
  await h.runtime.commit();
  reject(Object.assign(Error('late decline'), { acceptanceOutcome: 'declined' }));
  await first;
  await h.runtime.commit();
  assert.equal(requests[0]?.idempotencyKey, requests[1]?.idempotencyKey);
  assert.equal(requests[1]?.idempotencyKey, requests[2]?.idempotencyKey);
});

test('prepared readiness expires without retiring the original attempt identity', async () => {
  const now = Date.now();
  const originalNow = Date.now;
  const app = harness({
    artwork: { upload: async () => ({}) },
    review: { prepare: async () => ({ expiresAt: new Date(now + 1000).toISOString() }) },
    cart: { commit: async (request) => receipt(request) },
  });
  try {
    await app.runtime.commit(true);
    const identity = app.runtime.reviewIntentId;
    assert.equal(app.runtime.prepared, true);
    Date.now = () => now + 1001;
    assert.equal(app.runtime.prepared, false);
    assert.equal(app.runtime.reviewIntentId, identity);
  } finally {
    Date.now = originalNow;
  }
});

test('refreshed terms require a separate Add without reporting cart failure', async () => {
  let calls = 0;
  const app = harness({
    artwork: { upload: async () => ({}) },
    cart: {
      commit: async (request) => {
        if (++calls === 1)
          throw Object.assign(new Error('Review refreshed terms'), {
            reviewRequired: true,
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          });
        return receipt(request);
      },
    },
  });
  await app.runtime.commit();
  // T5-5: the review says it changed, until the buyer acts on it.
  assert.deepEqual(app.state.commit, { kind: 'idle', reviewUpdated: true });
  assert.equal(app.state.completion, null);
  assert.equal(app.runtime.prepared, true);
  assert.equal(calls, 1);
  await app.runtime.commit();
  assert.equal((app.state.completion as CartReceipt | null)?.kind, 'applied');
});

test('refresh preparation is cancellable and its late result cannot clear newer work', async () => {
  const held = delayed();
  const newer = delayed();
  const requests: CartRequest[] = [];
  const app = harness({
    artwork: { upload: async () => ({}) },
    cart: {
      commit: async (request) => {
        requests.push(request);
        request.onPreparing?.();
        return requests.length === 1 ? held.promise : newer.promise;
      },
    },
  });
  const first = app.runtime.commit();
  assert.equal(app.state.commit.kind, 'preparing');
  app.runtime.cancelPreparation();
  app.dispatch({ type: 'step-selected', step: 1 });
  app.dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  assert.equal(app.state.step, 1);
  app.dispatch({ type: 'step-selected', step: 2 });
  const second = app.runtime.commit();
  assert.equal(app.state.commit.kind, 'preparing');
  assert.notEqual(requests[0].requestId, requests[1].requestId);
  held.resolve({});
  await first;
  assert.equal(app.state.commit.kind, 'preparing');
  newer.resolve({});
  await second;
});

test('an ambiguous dispatched attempt replays its identity after the presentation deadline', async () => {
  const now = Date.now();
  const originalNow = Date.now;
  const requests: CartRequest[] = [];
  let preparations = 0;
  const app = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async () => {
        preparations++;
        return { expiresAt: new Date(now + 1000).toISOString() };
      },
    },
    cart: {
      commit: async (request) => {
        requests.push(request);
        if (requests.length === 1) throw Error('Unknown acceptance');
        return receipt(request);
      },
    },
  });
  try {
    await app.runtime.commit(true);
    await app.runtime.commit();
    Date.now = () => now + 1001;
    assert.equal(app.runtime.prepared, true, 'deadline cannot revoke reconciliation of an unknown dispatch');
    await app.runtime.commit(true);
    assert.equal(preparations, 1);
    await app.runtime.commit();
    assert.equal(requests[1].idempotencyKey, requests[0].idempotencyKey);
    assert.equal(requests[1].design.id, requests[0].design.id);
  } finally {
    Date.now = originalNow;
  }
});

test('preflight failure has no dispatched acceptance and loses expired readiness', async () => {
  const now = Date.now();
  const originalNow = Date.now;
  const app = harness({
    artwork: { upload: async () => ({}) },
    review: { prepare: async () => ({ expiresAt: new Date(now + 1000).toISOString() }) },
    cart: {
      commit: async (request) => {
        request.onPreparing?.();
        throw Error('Cart read unavailable');
      },
    },
  });
  try {
    await app.runtime.commit(true);
    await app.runtime.commit();
    assert.equal(app.state.commit.kind, 'failed');
    assert.equal(app.state.commit.kind === 'failed' && app.state.commit.preparation, true);
    Date.now = () => now + 1001;
    assert.equal(app.runtime.prepared, false);
  } finally {
    Date.now = originalNow;
  }
});

test('verified inline completion retains media expiry and renewal while rejecting editing and resubmission', async () => {
  const initial = ready();
  initial.rules = {
    ...initial.rules,
    variantMatrix: [{ rowId: 'white', columnId: 's', variantId: '7', available: true }],
  };
  const app = harness(
    {
      artwork: { upload: async () => ({}) },
      cart: { commit: async (request) => ({ ...receipt(request), authority: 'shopify' }) },
    },
    initial,
  );
  await app.runtime.commit();
  assert.equal(app.state.completion?.authority, 'shopify');
  const current = app.state.artworks[0]!;
  const expired = designerReducer(app.state, {
    type: 'artwork-preview-expired',
    id: current.id,
    expectedExpiry: current.previewExpiresAt,
  });
  assert.equal(expired.artworks[0]?.url, '', 'expired capability cannot stay presented while navigation is blocked');
  const fresh = { ...current, url: 'https://example.test/renewed.png', previewExpiresAt: '2099-02-01T00:00:00Z' };
  const renewed = designerReducer(expired, {
    type: 'artwork-preview-refreshed',
    artwork: fresh,
    expectedExpiry: current.previewExpiresAt,
  });
  assert.equal(renewed.artworks[0]?.url, fresh.url);
  const unavailable = designerReducer(renewed, {
    type: 'artwork-unavailable',
    id: fresh.id,
    expectedExpiry: fresh.previewExpiresAt,
  });
  assert.equal(
    unavailable.artworks.some((artwork) => artwork.id === fresh.id),
    false,
  );
  assert.equal(unavailable.completion, app.state.completion, 'lifecycle changes preserve verified completion');
  assert.equal(designerReducer(unavailable, { type: 'step-selected', step: 0 }), unavailable);
  assert.equal(canCommitDesign(unavailable), false);
  const closed = designerReducer(unavailable, { type: 'close-requested' });
  assert.equal(closed.open, false);
  assert.equal(closed.modal.kind, 'closed');
  assert.equal(
    closed.completion,
    null,
    'closing retires the inline completion as the existing product-return action does',
  );
});

test('a cart over the signed-set capacity fails preparation as a cart limit, not an unavailable quote (#335)', async () => {
  const limit = () => Object.assign(Error('Cart limit reached'), { code: 'CAPACITY_EXCEEDED' });
  const reviewing = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async () => {
        throw limit();
      },
    },
    cart: {
      commit: async () => {
        throw Error('no purchase during preparation');
      },
    },
  });
  await reviewing.runtime.commit(true);
  assert.deepEqual(reviewing.state.commit, { kind: 'failed', cause: 'capacity', preparation: true });
  const adding = harness({
    artwork: { upload: async () => ({}) },
    cart: {
      commit: async (request) => {
        request.onPreparing?.();
        throw limit();
      },
    },
  });
  await adding.runtime.commit();
  assert.deepEqual(adding.state.commit, { kind: 'failed', cause: 'capacity', preparation: true });
  const lines = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async () => {
        throw Object.assign(limit(), { cartLines: true });
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  await lines.runtime.commit(true);
  assert.deepEqual(lines.state.commit, { kind: 'failed', cause: 'cart-lines', preparation: true });
  const other = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async () => {
        throw Error('Quote unavailable');
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  await other.runtime.commit(true);
  assert.deepEqual(other.state.commit, { kind: 'failed', cause: 'unknown', preparation: true });
});

test('a buyer error code becomes one failure cause, with a bounded wait only where the cause names one (#337)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const failing = (fields: Record<string, unknown>) => () =>
    Promise.reject(Object.assign(Error('Raw English server message'), fields));
  const reviewing = harness({
    artwork: { upload: async () => ({}) },
    review: { prepare: failing({ status: 409, code: 'BUSY', retryAfter: 2 }) },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  await reviewing.runtime.commit(true);
  assert.deepEqual(reviewing.state.commit, {
    kind: 'failed',
    cause: 'busy',
    preparation: true,
    retryAfterSeconds: 2,
    waiting: true,
  });
  // #362 follow-up: the session limit at Add to cart, with no upload before it.
  const adding = harness({
    artwork: { upload: async () => ({}) },
    cart: { commit: failing({ status: 429, code: 'SESSION_RATE_LIMITED', retryAfter: 1500.4 }) },
  });
  await adding.runtime.commit();
  assert.deepEqual(adding.state.commit, {
    kind: 'failed',
    cause: 'session-limited',
    preparation: false,
    retryAfterSeconds: 1501,
  });
  // An unknown code is a generic failure; a wait beyond the one-hour window is capped.
  for (const [fields, expected] of [
    [{ code: 'NOT_A_BUYER_CODE' }, { kind: 'failed', cause: 'unknown', preparation: false }],
    [
      { code: 'RATE_LIMITED', retryAfter: 1e12 },
      { kind: 'failed', cause: 'rate-limited', preparation: false, retryAfterSeconds: 3600, waiting: true },
    ],
    [
      { code: 'CART_BUSY', retryAfter: -5 },
      { kind: 'failed', cause: 'cart-busy', preparation: false },
    ],
  ] as const) {
    const h = harness({ artwork: { upload: async () => ({}) }, cart: { commit: failing(fields) } });
    await h.runtime.commit();
    assert.deepEqual(h.state.commit, expected, JSON.stringify(fields));
  }
});

test('REVIEW_REQUIRED at Add to cart is a definite no-commit: Retry reviews again under a new key (#337)', async () => {
  const commits: CartRequest[] = [];
  const preparations: CartRequest[] = [];
  const h = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async (request) => {
        preparations.push(request);
      },
    },
    cart: {
      commit: async (request) => {
        commits.push(request);
        throw Object.assign(Error('Review required'), { status: 409, code: 'REVIEW_REQUIRED' });
      },
    },
  });
  await h.runtime.commit(true);
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, { kind: 'failed', cause: 'review-required', preparation: true });
  assert.equal(commitFailureView(h.state.commit as never, 'en').action, 'retry-review');
  await h.runtime.commit(true);
  assert.equal(preparations.length, 2, 'Retry prepares the current terms again');
  assert.notEqual(
    preparations[1]?.idempotencyKey,
    commits[0]?.idempotencyKey,
    'the rejected acceptance key is retired',
  );
  assert.equal(commits.length, 1);
});

test('Retry waits for Retry-After on BUSY and RATE_LIMITED; the runtime owns the timer (#337)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const h = harness({
    artwork: { upload: async () => ({}) },
    cart: {
      commit: async () => {
        calls++;
        throw Object.assign(Error('Busy'), { status: 409, code: 'BUSY', retryAfter: 3 });
      },
    },
  });
  await h.runtime.commit();
  assert.deepEqual(h.state.commit, {
    kind: 'failed',
    cause: 'busy',
    preparation: false,
    retryAfterSeconds: 3,
    waiting: true,
  });
  assert.equal(commitFailureView(h.state.commit as never, 'en').waiting, true);
  await h.runtime.commit();
  assert.equal(calls, 1, 'nothing is re-sent while the wait runs');
  t.mock.timers.tick(2999);
  assert.equal(h.state.commit.kind === 'failed' && 'waiting' in h.state.commit && h.state.commit.waiting, true);
  t.mock.timers.tick(1);
  assert.deepEqual(h.state.commit, {
    kind: 'failed',
    cause: 'busy',
    preparation: false,
    retryAfterSeconds: 3,
    waiting: false,
  });
  await h.runtime.commit();
  assert.equal(calls, 2, 'Add to cart repeats once the wait has passed');
  // Without Retry-After there is nothing to wait for.
  assert.deepEqual(commitFailure({ code: 'RATE_LIMITED' }, true), {
    cause: 'rate-limited',
    preparation: true,
    waiting: false,
  });
});

test('each failure cause routes its own primary action; the cart lock is never a review failure (#337)', () => {
  const action = (failure: Parameters<typeof commitFailureView>[0]) => commitFailureView(failure, 'en').action;
  assert.equal(action(commitFailure({ code: 'UNAVAILABLE' }, true)), 'retry-review');
  assert.equal(action(commitFailure({ code: 'UNAVAILABLE' }, false)), 'retry-add');
  assert.equal(action(commitFailure({}, true)), 'retry-review');
  assert.equal(action(commitFailure({ code: 'CART_BUSY' }, false)), 'retry-add');
  // The cart lock is only taken while applying an accepted set, never while preparing.
  assert.deepEqual(commitFailure({ code: 'CART_BUSY' }, true), { cause: 'unknown', preparation: true });
  assert.equal(action(commitFailure({ code: 'CAPACITY_EXCEEDED' }, true)), 'edit-quantities');
  assert.equal(action(commitFailure({ code: 'ARTWORK_EXPIRED' }, false)), 'replace-artwork');
  assert.equal(action(commitFailure({ code: 'PRODUCT_UNAVAILABLE' }, true)), 'close');
});

test('a product in the cart that this company can’t have customized is named, and only Close is offered (#1228)', () => {
  const view = (fields: object) => commitFailureView(commitFailure(portFailure(fields), true), 'en');
  assert.deepEqual(view({ code: 'COMPANY_BUYER', item: 'Cap' }), {
    message: { key: 'customer:recovery.companyBuyerItem', args: [{ productName: 'Cap' }] },
    action: 'close',
    waiting: false,
  });
  assert.equal(view({ code: 'COMPANY_BUYER' }).message.key, 'customer:recovery.companyBuyer');
});

test('an exhausted session quota names the session limit and offers only Close, never Retry (#371)', async () => {
  // The buyer API marks a lifetime quota with `details.reason`; a bridged failure carries it as `reason`.
  for (const fields of [
    { status: 429, code: 'RATE_LIMITED', details: { reason: 'SESSION_QUOTA' } },
    { status: 429, code: 'RATE_LIMITED', reason: 'SESSION_QUOTA' },
  ]) {
    const failing = () => Promise.reject(Object.assign(Error('Raw English server message'), fields));
    const reviewing = harness({
      artwork: { upload: async () => ({}) },
      review: { prepare: failing },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    });
    await reviewing.runtime.commit(true);
    assert.deepEqual(reviewing.state.commit, { kind: 'failed', cause: 'session-quota', preparation: true });
    const adding = harness({ artwork: { upload: async () => ({}) }, cart: { commit: failing } });
    await adding.runtime.commit();
    assert.deepEqual(adding.state.commit, { kind: 'failed', cause: 'session-quota', preparation: false });
  }
  for (const preparation of [true, false])
    assert.deepEqual(commitFailureView({ cause: 'session-quota', preparation }, 'en'), {
      message: { key: 'customer:recovery.sessionQuota', args: [] },
      action: 'close',
      waiting: false,
    });
  // The reason is whitelisted for RATE_LIMITED only; without it the per-minute limit keeps Retry.
  for (const [fields, expected] of [
    [
      { status: 409, code: 'BUSY', reason: 'SESSION_QUOTA' },
      { kind: 'failed', cause: 'busy', preparation: false, waiting: false },
    ],
    [
      { status: 429, code: 'RATE_LIMITED', reason: 'OTHER' },
      { kind: 'failed', cause: 'rate-limited', preparation: false, waiting: false },
    ],
    [
      { status: 429, code: 'RATE_LIMITED' },
      { kind: 'failed', cause: 'rate-limited', preparation: false, waiting: false },
    ],
  ] as const) {
    const h = harness({
      artwork: { upload: async () => ({}) },
      cart: { commit: () => Promise.reject(Object.assign(Error('Raw English server message'), fields)) },
    });
    await h.runtime.commit();
    assert.deepEqual(h.state.commit, expected, JSON.stringify(fields));
  }
  assert.equal(commitFailureView(commitFailure({ code: 'RATE_LIMITED' }, false), 'en').action, 'retry-add');
});
test('explicit preparation Retry recovers a transient preflight read before quote expiry without accepting', async () => {
  const preparations: CartRequest[] = [];
  const commits: CartRequest[] = [];
  let cartReadAvailable = false;
  const app = harness({
    artwork: { upload: async () => ({}) },
    review: {
      prepare: async (request) => {
        preparations.push(request);
        return { expiresAt: new Date(Date.now() + 60000).toISOString() };
      },
    },
    cart: {
      commit: async (request) => {
        commits.push(request);
        request.onPreparing?.();
        if (!cartReadAvailable) throw Error('Transient preflight read');
        request.onMutating?.();
        return receipt(request);
      },
    },
  });
  await app.runtime.commit(true);
  await app.runtime.commit();
  assert.equal(app.state.commit.kind === 'failed' && app.state.commit.preparation, true);
  assert.equal(app.runtime.prepared, true, 'the original quote has not expired');
  cartReadAvailable = true;
  await app.runtime.commit(true);
  assert.equal(preparations.length, 2, 'Retry must perform preparation rather than hit the prepared shortcut');
  assert.equal(preparations[1].idempotencyKey, preparations[0].idempotencyKey);
  assert.equal(commits.length, 1, 'preparation retry cannot accept or apply a cart');
  assert.equal(app.state.commit.kind, 'idle');
  assert.equal(app.state.completion, null);
  await app.runtime.commit();
  assert.equal(commits.length, 2);
  assert.equal(commits[1].idempotencyKey, commits[0].idempotencyKey);
  assert.notEqual(app.state.completion, null);
});

test('close confirmation keeps draft, cancels safely and resumes exact intent', () => {
  const original = ready();
  const requested = designerReducer(original, { type: 'close-requested' });
  assert.equal(requested.open, true);
  assert.equal(requested.modal.kind, 'confirm-close');
  assert.deepEqual(requested.prints, original.prints);
  assert.deepEqual(requested.quantities, original.quantities);
  const canceled = designerReducer(requested, { type: 'modal-closed' });
  assert.equal(canceled.open, true);
  assert.deepEqual(canceled.prints, original.prints);
  const closed = designerReducer(requested, { type: 'product-return-requested' });
  assert.equal(closed.open, false);
  const resumed = designerReducer(closed, { type: 'designer-reopened' });
  assert.deepEqual(resumed.prints, original.prints);
  assert.deepEqual(resumed.quantities, original.quantities);
  assert.equal(resumed.open, true);
});

test('a resumable draft opens behind the continue prompt as an unsaved new design (#347)', () => {
  const draft = {
    id: 'draft',
    prints: [{ id: 'front', artworkId: 'logo', method: 'print', size: 0 }],
    quantities: { 'white:s': 3 },
  };
  const base = ready();
  const offered = createDesignerState({
    rules: base.rules,
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: null,
    artworks: base.artworks,
    designerOpen: true,
    resumeDraft: draft,
  });
  assert.equal(offered.modal.kind, 'resume-draft');
  assert.equal(JSON.stringify(offered.prints), JSON.stringify(draft.prints));
  assert.deepEqual(offered.quantities, draft.quantities);
  assert.equal(offered.editing, null, 'the draft is not in the cart: it is added, never updated');
  assert.equal(offered.baseline, null);
  assert.equal(hasDraftChanges(offered), true, 'close asks, and same-page reopen keeps it');
  assert.equal(canCommitDesign({ ...offered, step: 2 }), false, 'no quote while the buyer decides');
  // Continue, Escape and the close button all only close the prompt and keep the draft.
  const continued = designerReducer(offered, { type: 'modal-closed' });
  assert.equal(continued.modal.kind, 'closed');
  assert.equal(JSON.stringify(continued.prints), JSON.stringify(draft.prints));
  assert.deepEqual(continued.quantities, draft.quantities);
  assert.equal(canCommitDesign({ ...continued, step: 2 }), true);
  // Start new opens clean.
  const fresh = designerReducer(offered, { type: 'new-design-requested' });
  assert.equal(fresh.modal.kind, 'closed');
  assert.deepEqual(fresh.prints, []);
  assert.deepEqual(fresh.quantities, {});
  assert.equal(hasDraftChanges(fresh), false);
});

test('a draft that could not be restored opens a clean Designer with a dismissible notice (#347)', () => {
  const base = ready();
  const notified = createDesignerState({
    rules: base.rules,
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: null,
    artworks: [],
    designerOpen: true,
    draftUnavailable: true,
  });
  assert.equal(notified.recovery.kind === 'message' && notified.recovery.reason, 'draft-unavailable');
  assert.equal(notified.modal.kind, 'closed', 'no continue prompt');
  assert.equal(hasDraftChanges(notified), false, 'the Designer is clean');
  assert.equal(designerReducer(notified, { type: 'recovery-dismissed' }).recovery.kind, 'none');
});

test('empty clean design closes without asking for confirmation', () => {
  const original = { ...ready(), prints: [], quantities: {}, artworks: [] };
  const closed = designerReducer(original, { type: 'close-requested' });
  assert.equal(closed.open, false);
  assert.equal(closed.modal.kind, 'closed');
});

test('closing an active upload asks without aborting and can keep the same request running', async () => {
  const deferred = delayed();
  let request!: UploadRequest;
  const app = harness({
    artwork: {
      upload: async (_file, value) => {
        request = value;
        return deferred.promise;
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const pending = app.runtime.upload(new File(['image'], 'pending.png', { type: 'image/png' }), 'front');
  app.dispatch({ type: 'upload-close-requested' });
  assert.equal(app.state.modal.kind, 'confirm-upload-cancel');
  assert.equal(app.state.upload.kind, 'reading');
  assert.equal(request.signal.aborted, false);
  app.dispatch({ type: 'upload-continue-requested' });
  assert.equal(app.state.modal.kind, 'artwork');
  deferred.resolve({ id: 'accepted', name: 'pending.png', url: '/pending.png', width: 10, height: 10 });
  await pending;
  assert.equal(app.state.prints[0].artworkId, 'accepted');
});

test('upload success or failure while interruption confirmation is open settles to the real result', async () => {
  for (const outcome of ['success', 'failure'] as const) {
    const deferred = delayed();
    const app = harness({
      artwork: { upload: async () => deferred.promise },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    });
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    const pending = app.runtime.upload(new File(['image'], 'pending.png', { type: 'image/png' }), 'front');
    app.dispatch({ type: 'upload-close-requested' });
    if (outcome === 'success')
      deferred.resolve({ id: 'accepted', name: 'pending.png', url: '/pending.png', width: 10, height: 10 });
    else deferred.reject(new Error('unavailable'));
    await pending;
    assert.equal(app.state.modal.kind, outcome === 'success' ? 'closed' : 'artwork');
    assert.equal(app.state.prints[0].artworkId, outcome === 'success' ? 'accepted' : 'logo');
  }
});

test('an upload finishing while closing the customizer keeps the close decision with the real result', async () => {
  for (const outcome of ['success', 'failure'] as const) {
    const deferred = delayed();
    const app = harness({
      artwork: { upload: async () => deferred.promise },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    });
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    const pending = app.runtime.upload(new File(['image'], 'pending.png', { type: 'image/png' }), 'front');
    app.dispatch({ type: 'close-requested' });
    assert.deepEqual(app.state.modal, {
      kind: 'confirm-upload-cancel',
      positionId: 'front',
      destination: 'customizer',
    });
    if (outcome === 'success')
      deferred.resolve({ id: 'accepted', name: 'pending.png', url: '/pending.png', width: 10, height: 10 });
    else deferred.reject(new Error('unavailable'));
    await pending;
    assert.equal(app.state.open, true);
    // Success: the edited design asks the ordinary close question. Failure: the error stays visible.
    assert.equal(app.state.modal.kind, outcome === 'success' ? 'confirm-close' : 'artwork');
    assert.equal(app.state.prints[0].artworkId, outcome === 'success' ? 'accepted' : 'logo');
    if (outcome === 'failure') assert.equal(app.state.upload.kind, 'failed');
  }
});

test('closing the customizer from a rejected upload asks without carrying the stale upload error', async () => {
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  await app.runtime.upload(new File(['%PDF'], 'doc.pdf', { type: 'application/pdf' }), 'front');
  assert.equal(app.state.upload.kind, 'failed');
  app.dispatch({ type: 'close-requested' });
  assert.equal(app.state.modal.kind, 'confirm-close');
  assert.deepEqual(app.state.upload, { kind: 'idle' }, 'the upload dialog closed, so its error must not follow');
});

test('three rejected uploads in a row leave the next valid upload able to finish (#349 sequence)', async () => {
  const requests: UploadRequest[] = [];
  const app = harness({
    artwork: {
      upload: async (file, request) => {
        requests.push(request);
        request.onProgress?.('uploading');
        request.onProgress?.('processing');
        if (file.name === 'corrupt.png') throw Object.assign(new Error('rejected'), { status: 422 });
        return { id: 'logo-asset', name: file.name, url: '/logo.png', width: 10, height: 10 };
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const rejected: string[] = [];
  for (const file of [
    new File(['not a png'], 'corrupt.png', { type: 'image/png' }),
    new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'huge-noise.png', { type: 'image/png' }),
    new File(['%PDF'], 'doc.pdf', { type: 'application/pdf' }),
  ]) {
    await app.runtime.upload(file, 'front');
    assert.equal(app.state.upload.kind, 'failed');
    if (app.state.upload.kind === 'failed') rejected.push(app.state.upload.reason);
  }
  assert.deepEqual(rejected, ['inspection-rejected', 'file-too-large', 'unsupported-file-type']);
  await app.runtime.upload(new File(['png'], 'logo.png', { type: 'image/png' }), 'front');
  assert.deepEqual(app.state.upload, { kind: 'idle' });
  assert.equal(app.state.modal.kind, 'closed');
  assert.equal(app.state.prints[0].artworkId, 'logo-asset');
  assert.equal(requests.length, 2, 'only server-checked files reach the upload port');
});

test('an artwork check that outlasts the client timeout ends with a retryable message and aborts the check', {
  timeout: 5000,
}, async () => {
  let request!: UploadRequest;
  const app = harness(
    {
      artwork: {
        upload: async (_file, value) => {
          request = value;
          value.onProgress?.('uploading');
          value.onProgress?.('processing');
          return new Promise((_resolve, reject) =>
            value.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            }),
          );
        },
      },
      cart: {
        commit: async () => {
          throw Error('unused');
        },
      },
    },
    ready(),
    { processingTimeoutMs: 20 },
  );
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const pending = app.runtime.upload(new File(['png'], 'logo.png', { type: 'image/png' }), 'front');
  assert.equal(app.state.upload.kind, 'reading');
  await pending;
  assert.equal(request.signal.aborted, true);
  // Read after the await; the earlier assertion narrowed the getter's type to 'reading'.
  const settled = (): DesignerState['upload'] => app.state.upload;
  const { token: _token, ...failure } = settled() as Extract<DesignerState['upload'], { kind: 'failed' }>;
  assert.deepEqual(failure, { kind: 'failed', target: 'front', reason: 'processing-timeout', fileName: 'logo.png' });
  assert.equal(app.state.modal.kind, 'artwork');
});

test('the client check timeout covers only the checking phase and is cleared by a result', {
  timeout: 5000,
}, async () => {
  for (const phase of ['uploading', 'settled'] as const) {
    const deferred = delayed();
    let request!: UploadRequest;
    const app = harness(
      {
        artwork: {
          upload: async (_file, value) => {
            request = value;
            value.onProgress?.('uploading');
            if (phase === 'settled') {
              value.onProgress?.('processing');
              return { id: 'quick', name: 'logo.png', url: '/logo.png', width: 10, height: 10 };
            }
            return deferred.promise;
          },
        },
        cart: {
          commit: async () => {
            throw Error('unused');
          },
        },
      },
      ready(),
      { processingTimeoutMs: 20 },
    );
    app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
    const pending = app.runtime.upload(new File(['png'], 'logo.png', { type: 'image/png' }), 'front');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(request.signal.aborted, false, phase);
    if (phase === 'uploading') {
      assert.equal(app.state.upload.kind, 'reading');
      deferred.resolve({ id: 'slow-transfer', name: 'logo.png', url: '/logo.png', width: 10, height: 10 });
    }
    await pending;
    assert.deepEqual(app.state.upload, { kind: 'idle' }, phase);
  }
});

test('confirmed upload cancellation retains previous artwork and ignores the late result', async () => {
  const deferred = delayed();
  let request!: UploadRequest;
  const app = harness({
    artwork: {
      upload: async (_file, value) => {
        request = value;
        return deferred.promise;
      },
    },
    cart: {
      commit: async () => {
        throw Error('unused');
      },
    },
  });
  app.dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: 'front' } });
  const pending = app.runtime.upload(new File(['image'], 'pending.png', { type: 'image/png' }), 'front');
  const previous = structuredClone(app.state.prints);
  app.dispatch({ type: 'upload-close-requested' });
  app.runtime.cancelUpload();
  app.dispatch({ type: 'modal-closed' });
  deferred.resolve({ id: 'late', name: 'late.png', url: '/late.png', width: 10, height: 10 });
  await pending;
  assert.equal(request.signal.aborted, true);
  assert.deepEqual(app.state.prints, previous);
  assert.equal(app.state.modal.kind, 'closed');
  assert.equal(app.state.upload.kind, 'idle');
});

test('public close request preserves the existing pending-cart cancel and late-receipt behavior', async () => {
  const deferred = delayed();
  let request!: CartRequest;
  const app = harness({
    artwork: {
      upload: async () => {
        throw Error('unused');
      },
    },
    cart: {
      commit: async (value) => {
        request = value;
        return deferred.promise;
      },
    },
  });
  const pending = app.runtime.commit();
  assert.equal(app.state.commit.kind, 'pending');
  app.dispatch({ type: 'close-requested' });
  assert.equal(app.state.open, false);
  assert.equal(app.state.modal.kind, 'closed');
  app.runtime.cancel();
  app.dispatch({ type: 'designer-reopened' });
  deferred.resolve(receipt(request));
  await pending;
  assert.equal(request.signal.aborted, true);
  assert.equal(app.state.completion, null);
  assert.equal(app.state.prints[0].artworkId, 'logo');
});

test('a stale close gesture cannot add a confirmation to a closed workflow during a design switch', () => {
  const closed = designerReducer(ready(), { type: 'product-return-requested' });
  const stale = designerReducer(closed, { type: 'close-requested' });
  assert.equal(stale, closed);
  const resumed = designerReducer(stale, { type: 'designer-reopened' });
  assert.equal(resumed.open, true);
  assert.equal(resumed.modal.kind, 'closed');
});

function expiringHarness(ports: {
  prepare: DesignerPorts['review'] extends infer R ? (R extends { prepare: infer P } ? P : never) : never;
  commit(request: CartRequest): Promise<unknown>;
}) {
  return harness({
    artwork: { upload: async () => ({}) },
    review: { prepare: ports.prepare },
    cart: { commit: ports.commit },
  });
}
async function withClock<T>(offset: number, run: () => Promise<T> | T): Promise<T> {
  const originalNow = Date.now;
  Date.now = () => originalNow() + offset;
  try {
    return await run();
  } finally {
    Date.now = originalNow;
  }
}

test('an expired displayed quote stays addable and the port can re-propose and apply it in the same click', async () => {
  const commits: CartRequest[] = [];
  const app = expiringHarness({
    prepare: async () => ({ expiresAt: new Date(Date.now() + 300_000).toISOString() }),
    commit: async (request) => {
      commits.push(request);
      request.onPreparing?.();
      request.onMutating?.();
      return receipt(request);
    },
  });
  await app.runtime.commit(true);
  await withClock(301_000, async () => {
    assert.equal(app.runtime.prepared, false);
    assert.equal(app.runtime.expired, true, 'the displayed proposal is expired, not unavailable');
    assert.equal(canCommitDesign(app.state), true);
    const first = app.runtime.commit();
    const doubleClick = app.runtime.commit();
    await Promise.all([first, doubleClick]);
  });
  assert.equal(commits.length, 1, 'a double click cannot start a second application or proposal');
  assert.equal((app.state.completion as CartReceipt | null)?.kind, 'applied');
});

test('an expired quote whose fresh terms changed returns to the normal review state and needs another click', async () => {
  let calls = 0;
  const app = expiringHarness({
    prepare: async () => ({ expiresAt: new Date(Date.now() + 300_000).toISOString() }),
    commit: async (request) => {
      if (++calls === 1) {
        request.onPreparing?.();
        throw Object.assign(new Error('Review the refreshed quote'), {
          reviewRequired: true,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
      }
      return receipt(request);
    },
  });
  await app.runtime.commit(true);
  await withClock(301_000, async () => {
    await app.runtime.commit();
    assert.deepEqual(app.state.commit, { kind: 'idle', reviewUpdated: true });
    assert.equal(app.state.completion, null);
    assert.equal(app.runtime.prepared, true);
    assert.equal(app.runtime.expired, false);
    await app.runtime.commit();
  });
  assert.equal(calls, 2);
  assert.equal((app.state.completion as CartReceipt | null)?.kind, 'applied');
});

test('returning to an expired quote refreshes it once, silently, without a busy state', async () => {
  const preparations: CartRequest[] = [];
  const held = delayed();
  const app = expiringHarness({
    prepare: async (request) => {
      preparations.push(request);
      if (preparations.length === 2) await held.promise;
      return { expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
    commit: async () => {
      throw Error('no cart write');
    },
  });
  assert.equal(app.runtime.refreshExpired(), false, 'nothing displayed yet');
  await app.runtime.commit(true);
  assert.equal(app.runtime.refreshExpired(), false, 'an unexpired quote is not re-proposed');
  await withClock(301_000, async () => {
    assert.equal(app.runtime.refreshExpired(), true);
    assert.equal(app.runtime.refreshExpired(), false, 'repeated visibility events cannot stack proposals');
    assert.equal(app.state.commit.kind, 'refreshing');
    assert.equal(app.runtime.expired, true, 'the previous total stays displayed while refreshing');
    held.resolve(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(app.state.commit.kind, 'idle');
    assert.equal(app.runtime.prepared, true);
    assert.equal(app.runtime.refreshExpired(), false);
  });
  assert.equal(preparations.length, 2);
  assert.equal(preparations[1]?.idempotencyKey, preparations[0]?.idempotencyKey);
});

test('Add during a silent refresh supersedes it and its late result cannot change the add', async () => {
  const held = delayed();
  const commits: CartRequest[] = [];
  let preparations = 0;
  const app = expiringHarness({
    prepare: async () => {
      if (++preparations === 2) await held.promise;
      return { expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
    commit: async (request) => {
      commits.push(request);
      request.onPreparing?.();
      request.onMutating?.();
      return receipt(request);
    },
  });
  await app.runtime.commit(true);
  await withClock(301_000, async () => {
    assert.equal(app.runtime.refreshExpired(), true);
    await app.runtime.commit();
    held.resolve(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(commits.length, 1);
  assert.equal((app.state.completion as CartReceipt | null)?.kind, 'applied');
});

test('a failed silent refresh shows the existing preparation retry state', async () => {
  let preparations = 0;
  const app = expiringHarness({
    prepare: async () => {
      if (++preparations === 2) throw Object.assign(Error('Entitlement unavailable'), { status: 503 });
      return { expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
    commit: async () => {
      throw Error('no cart write');
    },
  });
  await app.runtime.commit(true);
  await withClock(301_000, async () => {
    assert.equal(app.runtime.refreshExpired(), true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(app.state.commit.kind === 'failed' && app.state.commit.preparation, true);
});

test('too little stock or a full cart is no longer said once a quantity changes', () => {
  const failed = (cause: 'cart-undone-stock' | 'cart-rejected-stock' | 'capacity' | 'cart-busy') =>
    ({ ...ready(), step: 1, commit: { kind: 'failed', cause, preparation: false } }) as DesignerState;
  const entered = { type: 'quantity-entered', color: 'white', size: 's', value: 1 } as const;
  for (const cause of ['cart-undone-stock', 'cart-rejected-stock', 'capacity'] as const) {
    assert.deepEqual(designerReducer(failed(cause), entered).commit, { kind: 'idle' }, cause);
    assert.deepEqual(designerReducer(failed(cause), { type: 'quantity-removed', key: 'white:s' }).commit, {
      kind: 'idle',
    });
    assert.equal(designerReducer(failed(cause), { type: 'step-selected', step: 1 }).commit.kind, 'failed');
  }
  // The product page's quantity moves along to another colour.
  const moved = { ...failed('cart-rejected-stock'), productPage: { color: 'white', size: 's', quantity: 1 } };
  const starting = { ...moved, startingQuantities: moved.quantities, colorRows: ['white'], baseline: null };
  assert.deepEqual(designerReducer(starting, { type: 'color-selected', color: 'black' }).commit, { kind: 'idle' });
  assert.equal(designerReducer(failed('cart-busy'), entered).commit.kind, 'failed', 'a quantity changes nothing there');
});

test('reducer: refreshing is cancellable and only its own request can fail it', () => {
  const state = designerReducer(ready(), { type: 'step-selected', step: 2 });
  const design = { id: 'design', prints: state.prints, quantities: state.quantities };
  const refreshing = designerReducer(state, {
    type: 'cart-commit-requested',
    requestId: 'r',
    design,
    preparation: true,
    refresh: true,
  });
  assert.equal(refreshing.commit.kind, 'refreshing');
  assert.equal(
    designerReducer(refreshing, {
      type: 'cart-commit-failed',
      requestId: 'other',
      failure: { cause: 'unknown', preparation: true },
    }),
    refreshing,
  );
  assert.equal(designerReducer(refreshing, { type: 'cart-commit-canceled' }).commit.kind, 'idle');
  assert.equal(
    designerReducer(refreshing, { type: 'cart-commit-requested', requestId: 'add', design }).commit.kind,
    'pending',
  );
});

test('an unfinished design reports each meaningful change under one stable draft ID; Start new uses another (#366)', async () => {
  const reports: { id: string; prints: unknown[]; quantities: Record<string, number | undefined> }[] = [];
  const prepared: CartRequest[] = [];
  const unplaced = designerReducer(ready(), { type: 'quantity-entered', color: 'white', size: 's', value: 0 });
  let state = unplaced;
  const dispatch = (event: DesignerEvent) => {
    state = designerReducer(state, event);
  };
  const ports = {
    artwork: { upload: async () => ({ id: 'x', name: 'x', url: '/x', width: 1, height: 1 }) },
    review: {
      prepare: async (request: CartRequest) => {
        prepared.push(request);
      },
    },
    cart: { commit: async (request: CartRequest) => receipt(request) },
    draft: { changed: (design: (typeof reports)[number]) => reports.push(structuredClone(design)) },
  } as unknown as DesignerPorts;
  const runtime = createDesignerRuntime(ports, () => state, dispatch);
  // Artwork placed, no quantities yet: that is already worth keeping.
  runtime.reportDraft();
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.prints.length, 1);
  assert.deepEqual(reports[0]?.quantities, { 'white:s': 0 });
  runtime.reportDraft();
  assert.equal(reports.length, 1, 'nothing changed: nothing is reported');
  dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  runtime.reportDraft();
  assert.equal(reports.length, 2);
  assert.equal(reports[1]?.id, reports[0]?.id, 'later edits keep the same draft');
  // Review saves the same draft as the autosave.
  dispatch({ type: 'step-selected', step: 2 });
  await runtime.commit(true);
  assert.equal(prepared[0]?.design.id, reports[0]?.id);
  dispatch({ type: 'quantity-entered', color: 'white', size: 's', value: 4 });
  await runtime.commit(true);
  assert.equal(prepared[1]?.design.id, reports[0]?.id, 'a changed design is still the same draft');
  // Start new: a different draft, reported only once it holds something.
  runtime.startNewDesign();
  dispatch({ type: 'new-design-requested' });
  runtime.reportDraft();
  assert.equal(reports.length, 2, 'an empty design is not reported');
  dispatch({ type: 'position-added', print: { id: 'front', artworkId: 'logo', method: 'print', size: 0 } });
  runtime.reportDraft();
  assert.equal(reports.length, 3);
  assert.notEqual(reports[2]?.id, reports[0]?.id);
});

test('a design offered behind "Continue your customization?" is not reported until the buyer continues it (#366)', () => {
  const reports: unknown[] = [];
  const draft = {
    id: 'earlier',
    prints: [{ id: 'front', artworkId: 'logo', method: 'print', size: 0 }],
    quantities: {},
  };
  let state = createDesignerState({
    rules: ready().rules,
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: 'front',
    artworks: [{ id: 'logo', name: 'Logo', url: '/logo.svg', width: 30, height: 20 }],
    designerOpen: true,
    resumeDraft: draft,
  });
  const runtime = createDesignerRuntime(
    {
      artwork: { upload: async () => ({ id: 'x', name: 'x', url: '/x', width: 1, height: 1 }) },
      cart: { commit: async (request) => receipt(request) },
      draft: { changed: (design) => reports.push(design), reverted: () => {} },
    },
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  runtime.reportDraft();
  assert.equal(reports.length, 0);
  state = designerReducer(state, { type: 'modal-closed' });
  runtime.reportDraft();
  assert.equal(reports.length, 1);
});

function draftReports() {
  const events: string[] = [];
  const ports = {
    artwork: { upload: async () => ({ id: 'x', name: 'x', url: '/x', width: 1, height: 1 }) },
    cart: { commit: async (request: CartRequest) => receipt(request) },
    draft: {
      changed: (design: { id: string; prints: unknown[] }) =>
        events.push(`changed ${design.id} ${design.prints.length}`),
      reverted: (id: string) => events.push(`reverted ${id}`),
    },
  } as unknown as DesignerPorts;
  return { events, ports };
}

test('a chosen size that sells out stays in the draft, so it is there when it returns, but is never committed', () => {
  const reported: CartRequest['design'][] = [];
  const ports = {
    ...draftReports().ports,
    draft: { changed: (design: CartRequest['design']) => reported.push(design), reverted: () => {} },
  } as unknown as DesignerPorts;
  // `m` was chosen while it was for sale; the refreshed configuration says it no longer is.
  const state: DesignerState = { ...matrixReady(), step: 2, quantities: { 'white:s': 1, 'white:m': 2 } };
  createDesignerRuntime(
    ports,
    () => state,
    () => {},
  ).reportDraft();
  assert.deepEqual(reported[0]?.variants, [
    { variantId: '9007199254740993123', quantity: 1 },
    { variantId: '1002', quantity: 2 },
  ]);
  assert.equal(canCommitDesign(state), false);
});

test('a reported design that is emptied again tells the host, so a reload does not offer what was removed (#366)', () => {
  const { events, ports } = draftReports();
  let state = designerReducer(ready(), { type: 'quantity-entered', color: 'white', size: 's', value: 0 });
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  runtime.reportDraft();
  const id = String(events[0]).split(' ')[1];
  state = designerReducer(state, { type: 'position-removed', positionId: 'front' });
  runtime.reportDraft();
  runtime.reportDraft();
  assert.deepEqual(events, [`changed ${id} 1`, `reverted ${id}`], 'reported once');
  // Placed again, it is reported again under the same draft.
  state = designerReducer(state, { type: 'recovery-undone' });
  runtime.reportDraft();
  assert.deepEqual(events.at(-1), `changed ${id} 1`);
});

test('a cart line edited and then undone back to the cart tells the host (#366)', () => {
  const { events, ports } = draftReports();
  const line = {
    id: 'line',
    prints: [{ id: 'front', artworkId: 'logo', method: 'print', size: 0 }],
    quantities: { 'white:s': 2 },
  };
  let state = createDesignerState({
    rules: ready().rules,
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: 'front',
    artworks: [{ id: 'logo', name: 'Logo', url: '/logo.svg', width: 30, height: 20 }],
    designerOpen: true,
    initialDesign: line,
  });
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
  );
  runtime.reportDraft();
  assert.deepEqual(events, [], 'the unchanged cart line is not a draft');
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 5 });
  runtime.reportDraft();
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 2 });
  runtime.reportDraft();
  assert.deepEqual(events, ['changed line 1', 'reverted line']);
});

test('a continued design keeps its draft and is not saved again until the buyer changes it (#366)', () => {
  const { events, ports } = draftReports();
  const draft = {
    id: 'earlier',
    prints: [{ id: 'front', artworkId: 'logo', method: 'print', size: 0 }],
    quantities: {},
  };
  let state = createDesignerState({
    rules: ready().rules,
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: 'front',
    artworks: [{ id: 'logo', name: 'Logo', url: '/logo.svg', width: 30, height: 20 }],
    designerOpen: true,
    resumeDraft: draft,
  });
  const runtime = createDesignerRuntime(
    ports,
    () => state,
    (event) => {
      state = designerReducer(state, event);
    },
    { resumeDraftId: 'earlier' },
  );
  state = designerReducer(state, { type: 'modal-closed' });
  runtime.reportDraft();
  assert.deepEqual(events, [], 'Continue alone writes nothing');
  state = designerReducer(state, { type: 'quantity-entered', color: 'white', size: 's', value: 3 });
  runtime.reportDraft();
  assert.deepEqual(events, ['changed earlier 1'], 'its edits update the same draft');
  state = designerReducer(state, { type: 'position-removed', positionId: 'front' });
  runtime.reportDraft();
  assert.deepEqual(events.at(-1), 'reverted earlier');
});

test('a new design starts with the product page variant and quantity, which are no unsaved work', () => {
  const matrix = [
    { rowId: 'white', columnId: 's', variantId: '1', available: true },
    { rowId: 'black', columnId: 's', variantId: '2', available: true },
    { rowId: 'white', columnId: 'm', variantId: '3', available: true },
    { rowId: 'black', columnId: 'm', variantId: '4', available: false },
  ];
  const input = {
    rules: {
      positions: [],
      colorIds: ['white', 'black'],
      sizeIds: ['s', 'm'],
      availableSizes: { white: ['s', 'm'], black: ['s'] },
      variantMatrix: matrix,
      maxQuantity: 10,
      deferablePositions: [],
    },
    view: 'front',
    color: 'white',
    prints: [],
    active: 'front',
    expanded: null,
    artworks: [],
    designerOpen: true,
  };
  const hint = (color: string, size: string, quantity: number) =>
    ({ type: 'product-page-selection-hinted', color, size, quantity }) as const;
  const started = designerReducer(createDesignerState(input), hint('black', 's', 3));
  assert.deepEqual([started.color, started.colorRows, started.quantities], ['black', ['black'], { 'black:s': 3 }]);
  assert.equal(designerReducer(started, { type: 'close-requested' }).open, false, 'nothing to ask about');

  // The page's next choice is followed, within the Designer's limit; a variant that is not for sale stays at 0.
  assert.deepEqual(designerReducer(started, hint('white', 'm', 50)).quantities, { 'white:m': 10 });
  const soldOut = designerReducer(started, hint('black', 'm', 2));
  assert.deepEqual([soldOut.color, soldOut.quantities], ['black', {}]);

  // Another colour replaces the one from the page. Once the buyer enters a quantity, it is ordered beside it.
  const moved = designerReducer(started, { type: 'color-selected', color: 'white' });
  assert.deepEqual([moved.colorRows, moved.quantities], [['white'], { 'white:s': 3 }]);
  const inWhite = designerReducer(createDesignerState(input), hint('white', 'm', 3));
  const inBlack = designerReducer(inWhite, { type: 'color-selected', color: 'black' });
  assert.deepEqual(inBlack.quantities, {}, 'black is not sold in M');
  assert.deepEqual(designerReducer(inBlack, { type: 'color-selected', color: 'white' }).quantities, { 'white:m': 3 });
  const edited = designerReducer(started, { type: 'quantity-entered', color: 'black', size: 's', value: 4 });
  assert.deepEqual(designerReducer(edited, { type: 'color-selected', color: 'white' }).colorRows, ['black', 'white']);
  assert.deepEqual(designerReducer(edited, hint('white', 's', 1)).quantities, { 'black:s': 4 });
  // Without artwork nothing is saved and this page keeps it: Close doesn't ask (#1321).
  assert.equal(designerReducer(edited, { type: 'close-requested' }).open, false);

  // The page's answer can come after artwork was added. Its quantity still counts, in the colour the design shows.
  const print = { ...ready().prints[0]!, id: 'front' };
  const early = { ...createDesignerState(input), prints: [print] };
  for (const step of [0, 1] as const) {
    const late = designerReducer({ ...early, step }, hint('white', 'm', 3));
    assert.deepEqual([late.color, late.quantities, late.prints], ['white', { 'white:m': 3 }, [print]]);
  }
  const other = designerReducer(early, hint('black', 's', 2));
  assert.deepEqual([other.color, other.colorRows, other.quantities], ['white', ['white'], { 'white:s': 2 }]);
  const own = designerReducer(early, { type: 'quantity-entered', color: 'white', size: 's', value: 4 });
  assert.deepEqual(designerReducer(own, hint('white', 's', 1)).quantities, { 'white:s': 4 }, 'the buyer chose it');
  const reviewing = { ...designerReducer(early, hint('white', 's', 2)), step: 2 as const };
  assert.deepEqual(designerReducer(reviewing, hint('white', 's', 5)).quantities, { 'white:s': 2 }, 'not in Review');

  // A resumed design keeps its own quantities; starting over uses the page's.
  const offered = createDesignerState({
    ...input,
    resumeDraft: { id: 'draft', prints: [], quantities: { 'white:s': 7 } },
  });
  const resumed = designerReducer(offered, hint('black', 's', 2));
  assert.deepEqual(resumed.quantities, { 'white:s': 7 });
  assert.deepEqual(designerReducer(resumed, { type: 'new-design-requested' }).quantities, { 'black:s': 2 });
  // So does a design opened from the cart.
  const editing = createDesignerState({
    ...input,
    initialDesign: { id: 'cart', prints: [], quantities: { 'white:s': 7 } },
  });
  assert.deepEqual(designerReducer(editing, hint('black', 's', 2)).quantities, { 'white:s': 7 });
});

test('Review opens with an ordered colour on a printed side, both ways in, and changes nothing else (#1297)', () => {
  const before = lookedElsewhere();
  for (const event of [{ type: 'step-selected', step: 2 }, { type: 'step-advanced' }] as const)
    assert.deepEqual(designerReducer(before, event), { ...before, step: 2, color: 'white', view: 'front' }, event.type);
  // An ordered colour and a printed side stay as the buyer left them.
  const kept = lookedElsewhere({ 'white:s': 4, 'red:s': 1 });
  const print = { ...kept.prints[0]!, id: 'back' };
  const own = { ...kept, color: 'red', prints: [...kept.prints, print] };
  assert.deepEqual(designerReducer(own, { type: 'step-advanced' }), { ...own, step: 2 });
  // Other steps keep the colour and side that the buyer looks at.
  const quantities = designerReducer({ ...before, step: 0 }, { type: 'step-advanced' });
  assert.deepEqual([quantities.color, quantities.view], ['black', 'back']);
});

test('on Review a side without a print stays open, and another ordered colour only changes the picture (#1297)', () => {
  const review = designerReducer(lookedElsewhere({ 'white:s': 4, 'red:s': 1 }), { type: 'step-selected', step: 2 });
  const back = designerReducer(review, { type: 'view-selected', view: 'back' });
  assert.equal(designerReducer(back, { type: 'step-selected', step: 2 }).view, 'back');
  assert.deepEqual(designerReducer(back, { type: 'quantity-focused', color: 'red' }), { ...back, color: 'red' });
});

test('a colour that leaves the cart line on Review is no longer shown (#1297)', () => {
  const prints = ready().prints;
  const line = (quantities: Record<string, number>) => ({ id: 'cart-design', prints, quantities });
  const both = { 'white:s': 4, 'red:s': 1 };
  const review = { ...lookedElsewhere(both), step: 2 as const, color: 'white', view: 'back' };
  const inCart = { ...review, editing: 'cart-design', baseline: line(both) };
  const state = designerReducer(inCart, { type: 'cart-line-observed', design: line({ 'red:s': 1 }) });
  assert.deepEqual([state.color, state.view], ['red', 'back']);
  assert.equal(hasDraftChanges(state), false);
  const design = { ...inCart, step: 1 as const };
  assert.equal(designerReducer(design, { type: 'cart-line-observed', design: line({ 'red:s': 1 }) }).color, 'white');
});

test('undoing the removal of a colour without quantities does not show it on Review (#1297)', () => {
  const removed = designerReducer(lookedElsewhere(), { type: 'color-row-removed', color: 'black', name: 'Black' });
  const review = designerReducer(removed, { type: 'step-selected', step: 2 });
  const undone = designerReducer(review, { type: 'recovery-undone' });
  assert.deepEqual([undone.color, undone.colorRows], ['white', ['white', 'black', 'red']]);
});
