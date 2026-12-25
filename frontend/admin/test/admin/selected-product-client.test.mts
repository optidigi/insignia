import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema, SelectedProductSetupSchema } from '@insignia/contracts';
import {
  createSelectedProductClient,
  SelectedProductPublicationBlocked,
} from '../../src/islands/selected-product-client.ts';
import { isUnansweredRequest } from '../../src/shared/admin-request.ts';

const product = { id: 'gid://shopify/Product/111', title: 'T-shirt', status: 'ACTIVE', imageUrl: null, variants: [] };
const draft = MerchantDraftSchema.parse({
  version: 'm5-merchant-draft-v1',
  mode: 'required',
  shopCurrency: 'USD',
  methods: [],
  placements: [],
  productionOptions: [],
  pricingRules: [],
  geometry: { version: 'm5-geometry-v1', views: [], steps: [] },
});
const setup = SelectedProductSetupSchema.parse({
  version: 'selected-product-setup-v1',
  methodBindings: {},
  product: { id: product.id, title: product.title, images: [], methods: [], views: [] },
});
const preferences = {
  version: 'merchant-preferences-v1',
  shop: 'test.myshopify.com',
  authority: 'a'.repeat(64),
  canEdit: true,
  guidanceVersion: '0',
  wordingVersion: '0',
  notificationsVersion: '0',
  notifications: { customerArtworkEmail: true },
  guidance: { dismissed: false, completedSteps: [] },
  overlays: { en: { locale: 'en', messages: {} } },
};
const key = '11111111-1111-4111-8111-111111111111';
function fixture() {
  const memory = new Map<string, string>();
  const storage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memory.set(k, v);
    },
    removeItem: (k: string) => {
      memory.delete(k);
    },
  };
  let currentDraft = draft,
    version = '1',
    fail = true;
  const keys: string[] = [],
    bodies: string[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init)
      return {
        product,
        config: {
          configId: 'config-1',
          installationGeneration: '1',
          draftVersion: version,
          draft: currentDraft,
          currentShopCurrency: 'USD',
          publication: {
            state: 'DRAFT',
            revisionId: null,
            sourceDraftVersion: null,
            requestKey: null,
            activeRevisionId: null,
            reason: null,
            functionReadiness: null,
          },
          publishEligibility: { allowed: true, reason: null },
        },
      };
    const body = String(init.body);
    bodies.push(body);
    keys.push(new Headers(init.headers).get('Idempotency-Key')!);
    currentDraft = JSON.parse(body).draft;
    version = '2';
    if (fail) {
      fail = false;
      throw new Error('Reply lost after commit');
    }
    return { kind: 'saved', draftVersion: '2' };
  };
  return { storage, request, keys, bodies };
}
test('a lost save reply survives reload and retries the exact original draft, version and operation key', async () => {
  const f = fixture();
  const first = createSelectedProductClient({ productId: product.id, ...f, newKey: () => key });
  await first.load();
  await assert.rejects(first.save(setup));
  const reloaded = createSelectedProductClient({
    productId: product.id,
    ...f,
    newKey: () => {
      throw new Error('Must reuse original identity');
    },
  });
  await reloaded.load();
  await reloaded.retry();
  assert.deepEqual(f.keys, [`${key}:save`, `${key}:save`]);
  assert.equal(f.bodies[0], f.bodies[1]);
  assert.equal(reloaded.hasPending(), false);
});
test('missing journal custody sends no mutation', async () => {
  const f = fixture();
  const broken = createSelectedProductClient({
    productId: product.id,
    request: f.request,
    newKey: () => key,
    storage: {
      ...f.storage,
      getItem: () => null,
      setItem: () => {
        throw new Error('Storage unavailable');
      },
    },
  });
  await broken.load();
  await assert.rejects(broken.save(setup));
  assert.equal(f.keys.length, 0);
});

function configView(version = '1', state: 'DRAFT' | 'ACTIVE' | 'CONFLICT' | 'FAILED' = 'DRAFT') {
  return {
    product,
    config: {
      configId: 'config-1',
      installationGeneration: '1',
      draftVersion: version,
      draft: { ...draft, selectedSetup: setup },
      currentShopCurrency: 'USD',
      publishedSetup: state === 'ACTIVE' ? setup : null,
      publication: {
        state,
        revisionId: state === 'ACTIVE' ? 'old-revision' : null,
        activeRevisionId: state === 'ACTIVE' ? 'old-revision' : null,
        sourceDraftVersion: state === 'ACTIVE' ? '1' : null,
        requestKey: null,
        reason: null,
        functionReadiness: 'ready',
      },
      publishEligibility: { allowed: true, reason: null },
    },
  };
}
test('confirmed draft saves blocked by publication eligibility do not claim inherited changes or an unresolved mutation', async () => {
  const f = fixture();
  let saved = false;
  let publications = 0;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        publications++;
        throw new Error('Publication must remain blocked');
      }
      const view = configView(saved ? '2' : '1');
      return saved
        ? {
            ...view,
            config: {
              ...view.config,
              publishEligibility: { allowed: false, reason: 'Subscription verification unavailable' },
            },
          }
        : view;
    },
  });
  await client.load();
  await assert.rejects(client.publish(setup), (error: unknown) => {
    assert(error instanceof SelectedProductPublicationBlocked);
    assert.equal(error.view.config?.draftVersion, '2');
    assert.equal(error.message, 'Subscription verification unavailable');
    return true;
  });
  assert.equal(publications, 0);
  assert.equal(client.hasPending(), false);
});
test('older ACTIVE cannot acknowledge a newer publication; exact retry settles only its matching revision and source', async () => {
  const f = fixture();
  let version = '1',
    publishing = false,
    latest = false;
  const mutations: { key: string; body: string }[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) {
      const value = configView(version, publishing ? 'ACTIVE' : 'DRAFT');
      if (publishing && latest) {
        value.config.publication.sourceDraftVersion = '2';
        value.config.publication.revisionId = 'new-revision';
        value.config.publication.activeRevisionId = 'new-revision';
      }
      return value;
    }
    mutations.push({ key: new Headers(init.headers).get('Idempotency-Key')!, body: String(init.body) });
    if (init.method === 'PUT') {
      version = '2';
      return { kind: 'saved', draftVersion: '2' };
    }
    publishing = true;
    return { kind: 'accepted', state: 'REMOTE_PENDING', revisionId: 'new-revision' };
  };
  const client = createSelectedProductClient({ productId: product.id, storage: f.storage, request, newKey: () => key });
  await client.load();
  await client.publish(setup);
  assert.equal(client.hasPending(), true);
  latest = true;
  await client.retry();
  assert.equal(client.hasPending(), false);
  assert.equal(mutations.length, 3);
  assert.deepEqual(mutations[2], mutations[1]);
});
test('a publish that found foreign fields does not keep the merchant from publishing again', async () => {
  const f = fixture();
  const server = viewSavingServer({ kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      const answer = await server.request(path, init);
      if (!init && !path.endsWith('preferences') && !server.log.some((entry) => entry.startsWith('POST')))
        (answer as ReturnType<typeof configView>).config.publication.state = 'CONFLICT';
      return answer;
    },
  });
  await client.load();
  assert.equal(client.view()?.config?.publication.state, 'CONFLICT');
  assert.equal((await client.publish(setup)).config?.publication.state, 'ACTIVE');
});
test('authorization loss during an unknown save scrubs private custody and fences the late completion', async () => {
  const f = fixture();
  let denied = false,
    cleared = 0;
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent = new Promise<void>((resolve) => {
    started = resolve;
  });
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) {
      if (denied) throw Object.assign(new Error('Denied'), { status: 403 });
      return configView();
    }
    started();
    await gate;
    return { kind: 'saved', draftVersion: '2' };
  };
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request,
    newKey: () => key,
    onDenied: () => {
      cleared++;
    },
  });
  await client.load();
  const saving = client.save(setup);
  await sent;
  denied = true;
  await assert.rejects(client.peek());
  release();
  await assert.rejects(saving);
  assert.equal(cleared, 1);
  const marker = f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`)!;
  assert.ok(marker);
  const parsed = JSON.parse(marker);
  assert.equal(parsed.requiresReconciliation, true);
  assert.equal(parsed.key, key);
  assert.equal('setup' in parsed, false);
  assert.equal('draft' in parsed, false);
  await assert.rejects(client.retry());
});
test('a delayed passive read cannot replace a newer confirmed save baseline', async () => {
  const f = fixture();
  let current = configView(),
    hold = false,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init) {
        current = configView('2');
        return { kind: 'saved', draftVersion: '2' };
      }
      const snapshot = structuredClone(current);
      if (hold) {
        hold = false;
        await gate;
      }
      return snapshot;
    },
  });
  await client.load();
  hold = true;
  const reading = client.peek();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await client.save(setup);
  release();
  assert.equal(client.adoptObservation(await reading), false);
});

test('expired private save custody resolves through the original operation barrier without replaying its draft', async () => {
  const f = fixture();
  let clock = 0;
  const first = createSelectedProductClient({ productId: product.id, ...f, newKey: () => key, now: () => clock });
  await first.load();
  await assert.rejects(first.save(setup));
  clock = 3600001;
  const calls: unknown[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (init) {
      calls.push(JSON.parse(String(init.body)));
      assert.equal(new Headers(init.headers).get('Idempotency-Key'), `${key}:reconcile`);
      return { kind: 'resolved' };
    }
    return path.endsWith('preferences') ? preferences : configView('2');
  };
  const restored = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request,
    now: () => clock,
  });
  await restored.load();
  assert.deepEqual(calls, [{ action: 'reconcile', stage: 'save', operationKey: key }]);
  assert.equal(restored.hasPending(), false);
  assert.equal(f.keys.length, 1);
});

test('database JSON object ordering does not turn unchanged translated Method text into another publication review', async () => {
  const candidate = SelectedProductSetupSchema.parse({
    ...setup,
    product: {
      ...setup.product,
      methods: [
        {
          id: 'print',
          name: 'Print',
          pricing: 'fixed',
          amount: '1.00',
          translations: { nl: { name: 'Druk' }, de: { name: 'Druck' } },
        },
      ],
    },
  });
  const persisted = structuredClone(candidate);
  persisted.product.methods[0]!.translations = { de: { name: 'Druck' }, nl: { name: 'Druk' } };
  const f = fixture();
  let saved = false,
    published = false,
    publishes = 0;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        published = true;
        publishes++;
        return { kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' };
      }
      const value = configView(saved ? '2' : '1', published ? 'ACTIVE' : 'DRAFT');
      value.config.draft = { ...draft, selectedSetup: persisted };
      if (published) {
        value.config.publishedSetup = persisted;
        value.config.publication.revisionId = 'new-revision';
        value.config.publication.activeRevisionId = 'new-revision';
        value.config.publication.sourceDraftVersion = '2';
      }
      return value;
    },
  });
  await client.load();
  await client.publish(candidate);
  assert.equal(publishes, 1);
  assert.equal(client.hasPending(), false);
});

test('a newly required Method keep/remove review is adopted before any publication request', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const candidate = SelectedProductSetupSchema.parse({
    ...setup,
    product: {
      ...setup.product,
      methods: [{ id: 'print', name: 'Print', pricing: 'fixed', amount: '1.00' }],
      views: [
        {
          id: 'front',
          name: 'Front',
          imageUrl: '',
          imageWidth: 100,
          imageHeight: 100,
          placements: [
            {
              id: 'chest',
              name: 'Chest',
              rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
              widthCm: '1',
              heightCm: '1',
              methodIds: ['print'],
              sizes: [],
              logoLaterAllowed: true,
            },
          ],
        },
      ],
    },
    methodBindings: {
      print: {
        catalogMethodId: id,
        observedVersion: '1',
        name: { source: 'catalog', value: 'Print' },
        explanation: { source: 'catalog', value: '' },
        translations: {},
        prices: { default: { source: 'catalog', value: '1.00' } },
        review: null,
      },
    },
  });
  const persisted = structuredClone(candidate);
  persisted.methodBindings.print!.review = { reason: 'unassigned', catalogVersion: '1', decision: 'pending' };
  const f = fixture();
  let saved = false,
    publishes = 0;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        publishes++;
        throw new Error('Review must happen first');
      }
      const value = configView(saved ? '2' : '1');
      value.config.draft = { ...draft, selectedSetup: saved ? persisted : candidate };
      return value;
    },
  });
  await client.load();
  await assert.rejects(client.publish(candidate), /Review/);
  assert.equal(publishes, 0);
  assert.equal(client.hasPending(), false);
});
test('an explicit server no-effect rejection closes the publication attempt rather than trapping edits', async () => {
  const f = fixture();
  let saved = false;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init && JSON.parse(String(init.body)).action === 'reconcile')
        return { kind: 'resolved', publicationRecorded: false };
      if (init) throw Object.assign(new Error('Review required'), { status: 422, noEffect: true });
      return configView(saved ? '2' : '1');
    },
  });
  await client.load();
  await assert.rejects(client.publish(setup));
  assert.equal(client.hasPending(), false);
});

test('a publication validation rejection is durably fenced before local custody is released', async () => {
  const f = fixture();
  let saved = false,
    publications = 0,
    reconciliations = 0;
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) return configView(saved ? '2' : '1');
    if (init.method === 'PUT') {
      saved = true;
      return { kind: 'saved', draftVersion: '2' };
    }
    const body = JSON.parse(String(init.body));
    if (body.action === 'reconcile') {
      assert.deepEqual(body, { action: 'reconcile', stage: 'publish', operationKey: key });
      assert.equal(new Headers(init.headers).get('Idempotency-Key'), `${key}:reconcile`);
      reconciliations++;
      return { kind: 'resolved', publicationRecorded: false };
    }
    publications++;
    throw Object.assign(new Error('The selected Shopify image changed'), { status: 422 });
  };
  const client = createSelectedProductClient({ productId: product.id, storage: f.storage, request, newKey: () => key });
  await client.load();
  await assert.rejects(client.publish(setup), /image changed/);
  assert.equal(reconciliations, 1);
  assert.equal(publications, 1);
  assert.equal(client.hasPending(), false);
});

// A new store getting ready (STORE_PREPARING) is the same no-effect refusal: the merchant publishes again later.
// The plan refusals (Free's taken product slot, a missing plan feature, orders without artwork) are too: the
// merchant chooses this product for Free, changes the setup or upgrades.
const planRefusals = ['FREE_PRODUCT_TAKEN', 'PLAN_FEATURE_REQUIRED', 'LOGO_LATER_PLAN_REQUIRED'];
for (const code of [
  'PUBLICATION_UNAVAILABLE',
  'STORE_PREPARING',
  'STORE_SETUP_INTERRUPTED',
  'STORE_FUNCTIONS_UNAVAILABLE',
  ...planRefusals,
])
  test(`a definite first publish refusal (${code}) stays actionable when reconciliation is unavailable`, async () => {
    const f = fixture();
    let saved = false;
    const refusal = Object.assign(new Error('The Shopify product needs support'), {
      status: 422,
      code,
      noEffect: true,
    });
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      newKey: () => key,
      request: async (path, init) => {
        if (path.endsWith('preferences')) return preferences;
        if (init?.method === 'PUT') {
          saved = true;
          return { kind: 'saved', draftVersion: '2' };
        }
        if (init && JSON.parse(String(init.body)).action === 'reconcile') throw new Error('Reconciliation unavailable');
        if (init) throw refusal;
        return configView(saved ? '2' : '1');
      },
    });
    await client.load();
    await assert.rejects(client.publish(setup), (error) => error === refusal);
    assert.equal(client.hasPending(), false);
  });

// After the command recorded a revision, a later eligibility check refuses without `noEffect`: that publish may have
// had an effect, so its custody stays until reconciliation settles it.
for (const code of planRefusals)
  test(`a ${code} refusal without noEffect keeps custody when reconciliation is unavailable`, async () => {
    const f = fixture();
    let saved = false;
    const refusal = Object.assign(new Error('Plan refusal after the command'), { status: 422, code });
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      newKey: () => key,
      request: async (path, init) => {
        if (path.endsWith('preferences')) return preferences;
        if (init?.method === 'PUT') {
          saved = true;
          return { kind: 'saved', draftVersion: '2' };
        }
        if (init && JSON.parse(String(init.body)).action === 'reconcile') throw new Error('Reconciliation unavailable');
        if (init) throw refusal;
        return configView(saved ? '2' : '1');
      },
    });
    await client.load();
    await assert.rejects(client.publish(setup), (error) => error === refusal);
    assert.equal(client.hasPending(), true);
  });

test('a first publish refusal preserves the scrubbed intent when reconciliation denies access', async () => {
  const f = fixture();
  let saved = false;
  const refusal = Object.assign(new Error('The Shopify product needs support'), {
    status: 422,
    code: 'PUBLICATION_UNAVAILABLE',
    noEffect: true,
  });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init && JSON.parse(String(init.body)).action === 'reconcile')
        throw Object.assign(new Error('Denied'), { status: 403 });
      if (init) throw refusal;
      return configView(saved ? '2' : '1');
    },
  });
  await client.load();
  await assert.rejects(client.publish(setup), (error) => error === refusal);
  const stored = f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`);
  assert.ok(stored);
  const marker = JSON.parse(stored);
  assert.equal(marker.key, key);
  assert.equal(marker.requiresReconciliation, true);
  assert.equal('setup' in marker, false);
});

test('expired ambiguous publication reconciles absent and committed original intents before choosing a retry', async () => {
  for (const recorded of [false, true]) {
    const f = fixture();
    let clock = 0,
      saved = false,
      publications = 0,
      reconciliations = 0;
    const request = async (path: string, init?: RequestInit) => {
      if (path.endsWith('preferences')) return preferences;
      if (!init) return configView(saved ? '2' : '1');
      if (init.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      const body = JSON.parse(String(init.body));
      if (body.action === 'reconcile') {
        reconciliations++;
        return { kind: 'resolved', publicationRecorded: recorded };
      }
      publications++;
      if (publications === 1) throw new Error('Acknowledgement lost');
      assert.equal(new Headers(init.headers).get('Idempotency-Key'), `${key}:publish`);
      assert.deepEqual(body, { action: 'publish', configId: 'config-1', draftVersion: '2' });
      return { kind: 'accepted', state: 'PREPARING', revisionId: 'original-revision' };
    };
    const first = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request,
      newKey: () => key,
      now: () => clock,
    });
    await first.load();
    await assert.rejects(first.publish(setup));
    clock = 3600001;
    const next = createSelectedProductClient({ productId: product.id, storage: f.storage, request, now: () => clock });
    await next.load();
    if (next.hasPending()) await next.retry();
    assert.equal(reconciliations, recorded ? 2 : 1);
    assert.equal(publications, recorded ? 2 : 1);
    assert.equal(next.hasPending(), recorded, 'Only a genuinely recorded pending publication retains custody');
  }
});

test('business denial scrubs the proposal and a fresh authorized load fences the rejected publication without replay', async () => {
  const f = fixture();
  let saved = false,
    publications = 0,
    reconciliations = 0;
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) return configView(saved ? '2' : '1');
    if (init.method === 'PUT') {
      saved = true;
      return { kind: 'saved', draftVersion: '2' };
    }
    if (JSON.parse(String(init.body)).action === 'reconcile') {
      reconciliations++;
      return { kind: 'resolved', publicationRecorded: false };
    }
    publications++;
    throw Object.assign(new Error('Plan does not permit publication'), { status: 403 });
  };
  const first = createSelectedProductClient({ productId: product.id, storage: f.storage, request, newKey: () => key });
  await first.load();
  await assert.rejects(first.publish(setup));
  const marker = JSON.parse(f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`)!);
  assert.equal(marker.requiresReconciliation, true);
  assert.equal(marker.setup, undefined);
  assert.equal(marker.draft, undefined);
  const next = createSelectedProductClient({ productId: product.id, storage: f.storage, request });
  await next.load();
  assert.equal(next.hasPending(), false);
  assert.equal(publications, 1);
  assert.equal(reconciliations, 1);
});
test('oversized authoring content is rejected before any mutation or pending custody', async () => {
  const f = fixture();
  const client = createSelectedProductClient({ productId: product.id, ...f, newKey: () => key });
  await client.load();
  const translations = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [`en-x-l${index}`, { explanation: 'x'.repeat(2000) }]),
  );
  const large = {
    ...setup,
    product: {
      ...setup.product,
      methods: Array.from({ length: 32 }, (_, index) => ({
        id: `method_${index}`,
        name: 'Print',
        pricing: 'product' as const,
        amount: '',
        translations,
      })),
    },
  };
  await assert.rejects(client.save(large), /qualified save size/);
  assert.equal(f.keys.length, 0);
  assert.equal(client.hasPending(), false);
});
test('a different oversized proposal cannot erase an earlier unknown save operation', async () => {
  const f = fixture();
  const client = createSelectedProductClient({ productId: product.id, ...f, newKey: () => key });
  await client.load();
  await assert.rejects(client.save(setup));
  const journalKey = `insignia:selected-product-write:v1:${preferences.shop}:${product.id}`,
    original = f.storage.getItem(journalKey);
  const translations = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [`en-x-l${index}`, { explanation: 'x'.repeat(2000) }]),
  );
  const large = {
    ...setup,
    product: {
      ...setup.product,
      methods: Array.from({ length: 32 }, (_, index) => ({
        id: `method_${index}`,
        name: 'Print',
        pricing: 'product' as const,
        amount: '',
        translations,
      })),
    },
  };
  await assert.rejects(client.save(large), /exceeds the qualified save size/);
  assert.equal(f.storage.getItem(journalKey), original);
  assert.equal(f.keys.length, 1);
  await client.retry();
  assert.equal(client.hasPending(), false);
  assert.equal(f.keys.length, 2);
  assert.equal(f.bodies[0], f.bodies[1]);
});
test('a matching terminal failed publication releases custody without claiming the prior active revision as success', async () => {
  const f = fixture();
  let saved = false,
    publishing = false;
  const candidate = {
    ...setup,
    product: { ...setup.product, methods: [{ id: 'print', name: 'Print', pricing: 'product' as const, amount: '' }] },
  };
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        publishing = true;
        return { kind: 'accepted', state: 'FAILED', revisionId: 'failed-revision' };
      }
      const value = configView(saved ? '2' : '1', publishing ? 'FAILED' : 'DRAFT');
      value.config.draft = { ...draft, selectedSetup: candidate };
      if (publishing) {
        value.config.publication.revisionId = 'failed-revision';
        value.config.publication.sourceDraftVersion = '2';
        value.config.publication.activeRevisionId = 'old-revision';
        value.config.publishedSetup = setup;
      }
      return value;
    },
  });
  await client.load();
  const result = await client.publish(candidate);
  assert.equal(result.config?.publication.state, 'FAILED');
  assert.equal(result.config?.publication.activeRevisionId, 'old-revision');
  assert.equal(client.hasPending(), false);
});

/** Scripted save answers: `lose` is a 503, `reject` the server's coded 422; the fence (reconcile) works or is down. */
function scriptedSaves(writes: ('lose' | 'reject' | 'ok')[], fence: 'ok' | 'down') {
  const sent: { key: string; action: string }[] = [];
  let saved = false;
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) return configView(saved ? '2' : '1');
    const action = JSON.parse(String(init.body)).action;
    sent.push({ key: new Headers(init.headers).get('Idempotency-Key')!, action });
    if (action === 'reconcile') {
      if (fence === 'down') throw Object.assign(new Error('Admin service unavailable'), { status: 503 });
      return { kind: 'resolved' };
    }
    const next = writes.shift();
    if (next === 'lose') throw Object.assign(new Error('Admin service unavailable'), { status: 503 });
    if (next === 'reject')
      throw Object.assign(new Error('Review the configuration validation errors before saving or publishing.'), {
        status: 422,
        code: 'SETUP_SIZE_INVALID',
        noEffect: true,
      });
    saved = true;
    return { kind: 'saved', draftVersion: '2' };
  };
  return { request, sent };
}

test('a first save the server rejects with a 422 leaves no pending write, even when its fence cannot be sent', async () => {
  const f = fixture();
  const server = scriptedSaves(['reject'], 'down');
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  await assert.rejects(client.save(setup), { status: 422, code: 'SETUP_SIZE_INVALID' });
  assert.equal(client.hasPending(), false, 'The rejected request is final; a corrected save is a new request');
});

test('after a 422 the corrected save is a new request with its own key', async () => {
  const f = fixture();
  const server = scriptedSaves(['reject', 'ok'], 'ok');
  const keys = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => keys.shift()!,
  });
  await client.load();
  await assert.rejects(client.save(setup), { status: 422 });
  assert.equal(client.hasPending(), false);
  await client.save({ ...setup, product: { ...setup.product, title: 'Corrected' } });
  assert.deepEqual(
    server.sent.filter((entry) => entry.action === 'save').map((entry) => entry.key),
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:save', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:save'],
  );
  assert.equal(client.hasPending(), false);
});

test('a lost reply (503) keeps the write pending for Retry; a later 422 for that retry closes it once the fence is recorded', async () => {
  const f = fixture();
  const server = scriptedSaves(['lose', 'lose', 'reject'], 'ok');
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
    wait: async () => undefined,
  });
  await client.load();
  await assert.rejects(client.save(setup), { status: 503 });
  assert.equal(client.hasPending(), true, 'An unconfirmed write stays in custody for Retry');
  await assert.rejects(client.retry(), { status: 422 });
  assert.equal(client.hasPending(), false);
});

test('a 422 for a retried write whose fence cannot be sent keeps the original identity in custody', async () => {
  const f = fixture();
  const server = scriptedSaves(['lose', 'lose', 'reject'], 'down');
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
    wait: async () => undefined,
  });
  await client.load();
  await assert.rejects(client.save(setup), { status: 503 });
  await assert.rejects(client.retry(), { status: 422 });
  assert.equal(client.hasPending(), true, 'An earlier attempt of this key may still have committed');
});

for (const outcome of ['ACTIVE', 'FAILED', 'CONFLICT'] as const)
  test(`#436: an unanswered publish settles from a later read by its exact request key: ${outcome}`, async () => {
    const f = fixture();
    let saved = false,
      published = false;
    const candidate = {
      ...setup,
      product: { ...setup.product, methods: [{ id: 'print', name: 'Print', pricing: 'product' as const, amount: '' }] },
    };
    // The server keeps its own canonical form of the saved setup, not byte-identical to the journal.
    const canonical = { ...candidate, product: { ...candidate.product, title: `${candidate.product.title} (stored)` } };
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      newKey: () => key,
      request: async (path, init) => {
        if (path.endsWith('preferences')) return preferences;
        if (init?.method === 'PUT') {
          saved = true;
          return { kind: 'saved', draftVersion: '2' };
        }
        if (init) throw new Error('Admin request timed out');
        const value = configView(saved ? '2' : '1', published ? outcome : 'DRAFT');
        value.config.draft = { ...draft, selectedSetup: published ? canonical : candidate };
        if (published) {
          value.config.publication.revisionId = 'new-revision';
          value.config.publication.activeRevisionId = outcome === 'ACTIVE' ? 'new-revision' : 'old-revision';
          value.config.publication.sourceDraftVersion = '2';
          Object.assign(value.config.publication, { requestKey: `${key}:publish` });
          value.config.publishedSetup = outcome === 'ACTIVE' ? canonical : null;
        }
        return value;
      },
    });
    await client.load();
    await assert.rejects(client.publish(candidate), /timed out/);
    assert.equal(client.hasPendingPublication(), true, 'the unanswered request keeps its custody');
    published = true;
    const later = await client.peek();
    assert.ok(later);
    // Another request's outcome for the same draft does not settle this one, even when its
    // published setup has exactly the journaled bytes.
    const other = structuredClone(later);
    other.config!.publication.requestKey = 'another-key:publish';
    if (outcome === 'ACTIVE') other.config!.publishedSetup = candidate;
    assert.equal(client.adoptObservation(other), true);
    assert.equal(client.hasPending(), true);
    assert.equal(client.adoptObservation(later), true);
    assert.equal(client.hasPending(), false);
  });

test('the tab that published hands its request over once the server shows it as stopped, also after a reload', async () => {
  for (const reload of [false, true]) {
    const f = fixture();
    let saved = false,
      quiet = false;
    const request = async (path: string, init?: RequestInit) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) throw new Error('Admin request timed out');
      const value = configView(saved ? '2' : '1');
      if (saved)
        Object.assign(value.config.publication, {
          state: 'REMOTE_PENDING',
          revisionId: 'new-revision',
          sourceDraftVersion: '2',
          requestKey: `${key}:publish`,
          quiet,
        });
      return value;
    };
    const open = () =>
      createSelectedProductClient({ productId: product.id, storage: f.storage, newKey: () => key, request });
    let client = open();
    await client.load();
    await assert.rejects(client.publish(setup), /timed out/);
    client.adoptObservation(await client.peek());
    assert.equal(client.hasPendingPublication(), true, 'it may still be running');
    quiet = true;
    if (reload) {
      client = open();
      await client.load();
    } else client.adoptObservation(await client.peek());
    assert.equal(client.hasPending(), false);
  }
});

test('a recorded publish that the store stops leaves its request to the server', async () => {
  const f = fixture();
  let saved = false;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init && JSON.parse(String(init.body)).action === 'reconcile')
        return { kind: 'resolved', publicationRecorded: true };
      if (init) throw Object.assign(new Error('Refused'), { status: 422, code: 'STORE_FUNCTIONS_UNAVAILABLE' });
      return configView(saved ? '2' : '1');
    },
  });
  await client.load();
  await assert.rejects(client.publish(setup), /Refused/);
  assert.equal(client.hasPending(), false);
});

/** #468: a publish whose staff session ended between steps; the server answers `resend` `stops` times. */
function continuingPublication(stops: number, retryAfterMs?: number) {
  const f = fixture();
  let saved = false,
    published = false;
  const waits: { ms: number; sent: number }[] = [];
  const sent: { key: string | null; body: string; resendValidityMs: number | undefined }[] = [];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    wait: async (ms) => {
      waits.push({ ms, sent: sent.length });
    },
    request: async (path, init, resendValidityMs) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        sent.push({
          key: new Headers(init.headers).get('Idempotency-Key'),
          body: String(init.body),
          resendValidityMs,
        });
        if (sent.length <= stops)
          return {
            kind: 'resend',
            revisionId: 'new-revision',
            minimumValidityMs: 30000,
            message: 'Publication is still in progress.',
            ...(retryAfterMs ? { retryAfterMs } : {}),
          };
        published = true;
        return { kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' };
      }
      const value = configView(saved ? '2' : '1', published ? 'ACTIVE' : 'DRAFT');
      if (published) {
        value.config.publication.revisionId = 'new-revision';
        value.config.publication.activeRevisionId = 'new-revision';
        value.config.publication.sourceDraftVersion = '2';
        Object.assign(value.config.publication, { requestKey: `${key}:publish` });
      }
      return value;
    },
  });
  return { client, sent, waits, storage: f.storage };
}

test('#468: a resend answer re-sends the same publish once with the requested token validity', async () => {
  const f = continuingPublication(1);
  await f.client.load();
  const view = await f.client.publish(setup);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.equal(f.sent.length, 2);
  const [first, second] = f.sent;
  assert.equal(first?.resendValidityMs, undefined, 'the first send uses the ordinary token window');
  assert.equal(second?.resendValidityMs, 30000);
  assert.equal(second?.key, `${key}:publish`);
  assert.equal(second?.key, first?.key);
  assert.equal(second?.body, first?.body, 'the same request bytes');
  assert.equal(f.client.hasPending(), false, 'settled');
  assert.deepEqual(f.waits, [], 'sent at once');
});

test('#1161: a resend from a stopping server is sent again only after the wait it asks for', async () => {
  const f = continuingPublication(1, 20_000);
  await f.client.load();
  const view = await f.client.publish(setup);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.deepEqual(f.waits, [{ ms: 20_000, sent: 1 }], 'between the first send and the second');
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1]?.key, f.sent[0]?.key);
});

test('#468: a publish that keeps answering resend offers Retry at once, not a followed wait or endless resends', async () => {
  const f = continuingPublication(Number.POSITIVE_INFINITY);
  await f.client.load();
  await assert.rejects(f.client.publish(setup), (error) => {
    assert.equal(isUnansweredRequest(error), false, 'the server answered: it is stopped, not running unseen');
    return true;
  });
  assert.equal(f.sent.length, 4, 'three resends');
  assert.equal(f.client.hasPendingPublication(), true, 'Retry continues the original request');
  const stored = JSON.parse(f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`)!);
  assert.equal(stored.acceptedRevisionId, 'new-revision', 'its operation identity is kept for settlement');
});

/** An accepted publish the server left in progress (it stopped advancing or waits for Shopify) is
 * advanced only by sending the same request again. The `progressAfter`th send settles it;
 * `settleByWait` settles it on the server during that wait, without another send. */
function inProgressPublication(progressAfter: number, settleByWait = Number.POSITIVE_INFINITY) {
  const f = fixture();
  let clock = 1_000_000,
    saved = false,
    accepted = false,
    active = false;
  const sent: { key: string | null; body: string }[] = [];
  const waits: number[] = [];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    now: () => clock,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
      if (waits.length >= settleByWait) active = true;
    },
    request: async (path, init) => {
      if (path.endsWith('preferences')) return preferences;
      if (init?.method === 'PUT') {
        saved = true;
        return { kind: 'saved', draftVersion: '2' };
      }
      if (init) {
        sent.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: String(init.body) });
        accepted = true;
        if (sent.length >= progressAfter) active = true;
        return { kind: 'accepted', state: active ? 'ACTIVE' : 'REMOTE_PENDING', revisionId: 'new-revision' };
      }
      const value = configView(saved ? '2' : '1', active ? 'ACTIVE' : 'DRAFT');
      if (accepted)
        Object.assign(value.config.publication, {
          state: active ? 'ACTIVE' : 'REMOTE_PENDING',
          revisionId: 'new-revision',
          activeRevisionId: active ? 'new-revision' : null,
          sourceDraftVersion: '2',
          requestKey: `${key}:publish`,
        });
      return value;
    },
  });
  return { client, sent, waits };
}

test('an accepted publish left in progress is re-sent automatically until it is published', async () => {
  const f = inProgressPublication(3);
  await f.client.load();
  const view = await f.client.publish(setup);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.equal(f.client.hasPending(), false, 'settled without a manual Retry');
  assert.equal(f.sent.length, 3);
  assert.ok(
    f.sent.every((entry) => entry.key === `${key}:publish` && entry.body === f.sent[0]?.body),
    'the same request',
  );
  assert.deepEqual(f.waits, [5000, 5000], 'at the bounded cadence');
});

test('a publication that settles while the editor waits is not sent again', async () => {
  const f = inProgressPublication(Number.POSITIVE_INFINITY, 2);
  await f.client.load();
  const view = await f.client.publish(setup);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.equal(f.client.hasPending(), false);
  assert.equal(f.sent.length, 2, 'the read after the second wait settles it');
});

test('an accepted publish still in progress after the overall bound keeps custody and offers Retry', async () => {
  const f = inProgressPublication(Number.POSITIVE_INFINITY);
  await f.client.load();
  await assert.rejects(f.client.publish(setup), /still in progress/);
  assert.equal(f.client.hasPendingPublication(), true, 'Retry continues the original request');
  assert.equal(
    f.waits.reduce((sum, ms) => sum + ms, 0),
    5 * 60_000,
    'about five minutes',
  );
  assert.equal(f.sent.length, 61);
});

/** #713: a product without a configuration; `create` answers with the given shape. */
function firstSave(created: 'versioned' | 'legacy', saves: ('reject' | 'ok')[] = ['ok']) {
  const sent: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const createHeaders: (string | null)[] = [];
  let exists = false;
  let version = '1';
  const createdDraft = {
    ...draft,
    geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', variantImages: [], placements: [] }], steps: [] },
  };
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) {
      sent.push('GET preferences');
      return preferences;
    }
    if (!init) {
      sent.push('GET config');
      if (!exists) return { product, config: null };
      const view = configView(version);
      return { ...view, config: { ...view.config, draft: version === '1' ? createdDraft : view.config.draft } };
    }
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    sent.push(`${init.method} ${body.action}`);
    if (body.action === 'create') {
      createHeaders.push(new Headers(init.headers).get('X-Insignia-Create-Result'));
      exists = true;
      return created === 'versioned'
        ? { kind: 'created', configId: 'config-1', draftVersion: '1', installationGeneration: '1', draft: createdDraft }
        : { kind: 'created', configId: 'config-1' };
    }
    if (body.action === 'reconcile') return { kind: 'resolved' };
    if (saves.shift() === 'reject')
      throw Object.assign(new Error('Review the configuration validation errors before saving or publishing.'), {
        status: 422,
        code: 'SETUP_SIZE_INVALID',
        noEffect: true,
      });
    version = '2';
    return { kind: 'saved', draftVersion: '2' };
  };
  return { request, sent, bodies, createHeaders };
}

test('#713: a first save sends its create answer straight to the save, with no editor read in between', async () => {
  const f = fixture();
  const server = firstSave('versioned');
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  server.sent.length = 0;
  const view = await client.save(setup);
  assert.deepEqual(server.sent, ['POST create', 'PUT save', 'GET config']);
  const save = server.bodies.find((body) => body.action === 'save');
  assert.equal(save?.configId, 'config-1');
  assert.equal(save?.draftVersion, '1');
  assert.deepEqual(MerchantDraftSchema.parse(save?.draft).selectedSetup, setup);
  assert.equal(MerchantDraftSchema.parse(save?.draft).shopCurrency, 'USD');
  assert.equal(view.config?.draftVersion, '2');
  assert.equal(client.hasPending(), false);
  assert.deepEqual(server.createHeaders, ['version']);
});

test('#713: a readback that shows another configuration or installation than create returned disposes the editor', async () => {
  for (const changed of [{ configId: 'config-2' }, { installationGeneration: '2' }]) {
    const f = fixture();
    const server = firstSave('versioned');
    let created = false;
    const request = async (path: string, init?: RequestInit) => {
      const answer = await server.request(path, init);
      if (init && JSON.parse(String(init.body)).action === 'create') created = true;
      if (created && !init && !path.endsWith('preferences'))
        return { ...answer, config: { ...(answer as { config: object }).config, ...changed } };
      return answer;
    };
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request,
      newKey: () => key,
    });
    await client.load();
    await assert.rejects(client.save(setup), /Product installation changed/);
    await assert.rejects(client.load(), /no longer available/);
  }
});

test('#713: a create answer from an older receipt still reads the created configuration before saving', async () => {
  const f = fixture();
  const server = firstSave('legacy');
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  server.sent.length = 0;
  await client.save(setup);
  assert.deepEqual(server.sent, ['POST create', 'GET config', 'PUT save', 'GET config']);
  assert.equal(server.bodies.find((body) => body.action === 'save')?.draftVersion, '1');
});

test('#713: when the first save after a create is rejected, the next save saves the created configuration', async () => {
  const f = fixture();
  const server = firstSave('versioned', ['reject', 'ok']);
  const keys = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => keys.shift()!,
  });
  await client.load();
  await assert.rejects(client.save(setup), { status: 422 });
  server.sent.length = 0;
  await client.save({ ...setup, product: { ...setup.product, title: 'Corrected' } });
  assert.deepEqual(server.sent, ['PUT save', 'GET config']);
  assert.equal(server.bodies.filter((body) => body.action === 'create').length, 1);
});

/** #713: a product with a configuration; records each request and can answer writes with a denial. */
function repeatSave(input: { canEdit?: boolean; denySave?: 401 | 403 } = {}) {
  const sent: string[] = [];
  const authorities: (string | null)[] = [];
  let canEdit = input.canEdit ?? true;
  let version = '1';
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) {
      sent.push('GET preferences');
      return { ...preferences, canEdit };
    }
    if (!init) {
      sent.push('GET config');
      return configView(version);
    }
    const body = JSON.parse(String(init.body));
    sent.push(`${init.method} ${body.action}`);
    authorities.push(new Headers(init.headers).get('X-Insignia-Setup-Authority'));
    if (input.denySave) throw Object.assign(new Error('Edit permission required'), { status: input.denySave });
    version = String(Number(version) + 1);
    return { kind: 'saved', draftVersion: version };
  };
  return {
    request,
    sent,
    authorities,
    revoke: () => {
      canEdit = false;
    },
  };
}

test('#713: a repeat save sends the save first, with no preferences read before it', async () => {
  const f = fixture();
  const server = repeatSave();
  const keys = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => keys.shift()!,
  });
  await client.load();
  assert.deepEqual(server.sent, ['GET preferences', 'GET config']);
  server.sent.length = 0;
  await client.save(setup);
  await client.save({ ...setup, product: { ...setup.product, title: 'Second' } });
  assert.deepEqual(server.sent, ['PUT save', 'GET config', 'PUT save', 'GET config']);
  // The server checks the authority the editor loaded, on every write.
  assert.deepEqual(server.authorities, [preferences.authority, preferences.authority]);
});

test('#713: without edit permission at load, or as a later status read observed, a save sends nothing', async () => {
  const f = fixture();
  const readOnly = repeatSave({ canEdit: false });
  const blocked = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: readOnly.request,
    newKey: () => key,
  });
  await blocked.load();
  readOnly.sent.length = 0;
  await assert.rejects(blocked.save(setup), /Edit permission required/);
  assert.deepEqual(readOnly.sent, []);
  assert.equal(blocked.hasPending(), false);

  const server = repeatSave();
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  server.revoke();
  await client.peek();
  server.sent.length = 0;
  await assert.rejects(client.save(setup), /Edit permission required/);
  assert.deepEqual(server.sent, []);
  assert.equal(client.hasPending(), false);
});

for (const status of [401, 403] as const)
  test(`#713: a save the server refuses with ${status} disposes the editor and keeps no private draft`, async () => {
    const f = fixture();
    const server = repeatSave({ denySave: status });
    let cleared = 0;
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
      onDenied: () => {
        cleared++;
      },
    });
    await client.load();
    server.sent.length = 0;
    await assert.rejects(client.save(setup), { status });
    assert.deepEqual(server.sent, ['PUT save']);
    assert.equal(cleared, 1);
    const marker = JSON.parse(
      f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`)!,
    );
    assert.equal(marker.requiresReconciliation, true);
    assert.equal(marker.key, key);
    assert.equal('setup' in marker, false);
    assert.equal('draft' in marker, false);
    server.sent.length = 0;
    await assert.rejects(client.save(setup), /Load product before saving/);
    await assert.rejects(client.load(), /no longer available/);
    assert.deepEqual(server.sent, []);
  });

type Answer = 'ok' | 'permission' | 'network' | 'busy' | 'resend' | 403;
/** #713: a session whose writes answer from a script, per action; an unscripted write succeeds. */
function scriptedSession(script: { create?: Answer[]; save?: Answer[]; publish?: Answer[] }, configured = true) {
  const sent: string[] = [];
  let canEdit = true;
  let exists = configured;
  let version = '1';
  let lost = false;
  let authority = preferences.authority;
  let preferencesFailure: 'network' | null = null;
  const request = async (path: string, init?: RequestInit) => {
    if (lost) throw Object.assign(new Error('Authentication required'), { status: 401 });
    if (path.endsWith('preferences')) {
      sent.push('GET preferences');
      if (preferencesFailure) throw Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
      return { ...preferences, authority, canEdit };
    }
    if (!init) {
      sent.push('GET config');
      return exists ? configView(version) : { product, config: null };
    }
    const body = JSON.parse(String(init.body));
    sent.push(`${init.method} ${body.action}`);
    const answer = (script[body.action as 'create' | 'save' | 'publish'] ?? []).shift() ?? 'ok';
    if (answer === 'permission') {
      canEdit = false; // The session now lacks edit permission, as the route's refusal says.
      // The route's refusal before any effect, for a session that can still read (apps/web admin http.ts).
      throw Object.assign(new Error('Edit permission required'), { status: 403, code: 'EDIT_PERMISSION_REQUIRED' });
    }
    if (answer === 403) throw Object.assign(new Error('Current setup authority required'), { status: 403 });
    if (answer === 'busy') throw Object.assign(new Error('Busy'), { status: 409, code: 'BUSY' });
    if (answer === 'network') throw Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
    if (body.action === 'create') {
      exists = true;
      return { kind: 'created', configId: 'config-1', draftVersion: '1', installationGeneration: '1', draft };
    }
    if (body.action === 'save') {
      version = String(Number(version) + 1);
      return { kind: 'saved', draftVersion: version };
    }
    if (answer === 'resend') return { kind: 'resend', minimumValidityMs: 60_000 };
    return { kind: 'accepted', state: 'PENDING' };
  };
  return {
    request,
    sent,
    setCanEdit: (value: boolean) => {
      canEdit = value;
    },
    loseSession: () => {
      lost = true;
    },
    changeAuthority: () => {
      authority = 'b'.repeat(64);
    },
    failPreferences: () => {
      preferencesFailure = 'network';
    },
  };
}
const custodyKey = `insignia:selected-product-write:v1:${preferences.shop}:${product.id}`;
function session(server: { request(path: string, init?: RequestInit): Promise<unknown> }, storage = fixture().storage) {
  const events = { denied: 0, permission: [] as boolean[] };
  const client = createSelectedProductClient({
    productId: product.id,
    storage,
    request: server.request,
    newKey: () => key,
    wait: async () => undefined,
    onDenied: () => {
      events.denied++;
    },
    onEditPermission: (value) => {
      events.permission.push(value);
    },
  });
  return { client, events, storage };
}

const permissionCases: [string, Parameters<typeof scriptedSession>[0], boolean, string[], string[]][] = [
  ['a save', { save: ['permission'] }, true, ['PUT save', 'GET preferences'], ['PUT save', 'GET config']],
  [
    'a first save (create)',
    { create: ['permission'] },
    false,
    ['POST create', 'GET preferences'],
    ['POST create', 'PUT save', 'GET config'],
  ],
  [
    'the save after a create',
    { save: ['permission'] },
    false,
    ['POST create', 'PUT save', 'GET config', 'GET preferences'],
    ['PUT save', 'GET config'],
  ],
];
for (const [label, script, configured, sent, resent] of permissionCases)
  test(`#713: ${label} refused for lost edit permission keeps the editor and its draft, with no custody`, async () => {
    const server = scriptedSession(script, configured);
    const { client, events, storage } = session(server);
    await client.load();
    server.sent.length = 0;
    await assert.rejects(client.save(setup), /^Error: Edit permission required$/);
    assert.deepEqual(server.sent, sent);
    // Not disposed: no denial, nothing stored to reconcile, and the editor can still read.
    assert.equal(events.denied, 0);
    assert.deepEqual(events.permission, [false]);
    assert.equal(storage.getItem(custodyKey), null);
    assert.equal(client.hasPending(), false);
    server.sent.length = 0;
    // The recorded permission now refuses a save before any request.
    await assert.rejects(client.save(setup), /Edit permission required/);
    assert.deepEqual(server.sent, []);
    // Permission returns: a status read restores it, and the same draft saves (the created configuration, once).
    server.setCanEdit(true);
    await client.peek();
    assert.deepEqual(events.permission, [false, true]);
    server.sent.length = 0;
    await client.save(setup);
    assert.deepEqual(server.sent, resent);
    assert.equal(client.hasPending(), false);
  });

test('#713: a publish refused for lost edit permission after its save keeps the editor, with no custody', async () => {
  const server = scriptedSession({ publish: ['permission'] });
  const { client, events, storage } = session(server);
  await client.load();
  server.sent.length = 0;
  await assert.rejects(client.publish(setup), /Edit permission required/);
  assert.deepEqual(server.sent, ['PUT save', 'GET config', 'POST publish', 'GET preferences']);
  assert.equal(events.denied, 0);
  assert.equal(storage.getItem(custodyKey), null);
});

test('#713: a permission refusal for a key already sent keeps its custody, for Retry once permission returns', async () => {
  // The resent publish: its first send was answered, so the publication may already be under way.
  const resent = scriptedSession({ publish: ['resend', 'permission'] });
  const first = session(resent);
  await first.client.load();
  await assert.rejects(first.client.publish(setup), /Edit permission required/);
  assert.equal(first.events.denied, 0);
  assert.equal(JSON.parse(first.storage.getItem(custodyKey)!).stage, 'publish');
  assert.equal(first.client.hasPending(), true);

  // A Retry of a save whose reply was lost: the original may have committed.
  const lost = scriptedSession({ save: ['network', 'network', 'permission'] });
  const second = session(lost);
  await second.client.load();
  await assert.rejects(second.client.save(setup), /Failed to fetch/);
  await assert.rejects(second.client.retry(), /Edit permission required/);
  assert.equal(second.events.denied, 0);
  const journal = JSON.parse(second.storage.getItem(custodyKey)!);
  assert.equal(journal.key, key);
  assert.equal('setup' in journal, true);
});

test('#713: a save with no answer keeps its custody, and a later session loss reduces it to a marker', async () => {
  const server = scriptedSession({ save: ['network', 'network'] });
  const { client, events, storage } = session(server);
  await client.load();
  await assert.rejects(client.save(setup), /Failed to fetch/);
  assert.equal(client.hasPending(), true);
  assert.equal(JSON.parse(storage.getItem(custodyKey)!).key, key);
  // Authority lost (not edit permission alone): the status read disposes and keeps the operation identity only.
  server.loseSession();
  await assert.rejects(client.peek());
  assert.equal(events.denied, 1);
  const marker = JSON.parse(storage.getItem(custodyKey)!);
  assert.equal(marker.requiresReconciliation, true);
  assert.equal(marker.key, key);
  assert.equal('setup' in marker, false);
});

test('#713: an authority 403 on a save still disposes the editor and keeps only a marker', async () => {
  const server = scriptedSession({ save: [403] });
  const { client, events, storage } = session(server);
  await client.load();
  await assert.rejects(client.save(setup), { status: 403 });
  assert.equal(events.denied, 1);
  assert.deepEqual(events.permission, []);
  assert.equal(JSON.parse(storage.getItem(custodyKey)!).requiresReconciliation, true);
});

test('#713: a permission refusal re-verifies authority once, and a changed authority disposes the editor', async () => {
  const server = scriptedSession({ save: ['permission'] });
  const { client, events } = session(server);
  await client.load();
  server.changeAuthority();
  server.sent.length = 0;
  await assert.rejects(client.save(setup), /Selected setup authority changed/);
  assert.deepEqual(server.sent, ['PUT save', 'GET preferences']);
  assert.equal(events.denied, 1);
  await assert.rejects(client.save(setup), /Load product before saving/);
});

test('#713: a permission refusal with the same authority keeps the draft, and an unreadable verify keeps the editor', async () => {
  const same = scriptedSession({ save: ['permission'] });
  const first = session(same);
  await first.client.load();
  await assert.rejects(first.client.save(setup), /^Error: Edit permission required$/);
  assert.equal(first.events.denied, 0);
  assert.deepEqual(first.events.permission, [false]);
  assert.equal(first.storage.getItem(custodyKey), null);

  const offline = scriptedSession({ save: ['permission'] });
  const second = session(offline);
  await second.client.load();
  offline.failPreferences();
  await assert.rejects(second.client.save(setup), /^Error: Edit permission required$/);
  assert.equal(second.events.denied, 0);
  assert.deepEqual(second.events.permission, [false]);

  const lost = scriptedSession({ save: ['permission'] });
  const third = session(lost);
  await third.client.load();
  lost.loseSession();
  await assert.rejects(third.client.save(setup), { status: 401 });
  assert.equal(third.events.denied, 1);
});

/** #914: a new setup with one library Method, as the editor sends it before any save. */
const libraryMethodId = '22222222-2222-4222-8222-222222222222';
const newLibrarySetup = SelectedProductSetupSchema.parse({
  ...setup,
  product: {
    ...setup.product,
    methods: [{ id: libraryMethodId, name: 'Print', pricing: 'fixed', amount: '3.50' }],
    views: [
      {
        id: 'front',
        name: 'Front',
        imageUrl: '',
        imageWidth: 100,
        imageHeight: 100,
        placements: [
          {
            id: 'chest',
            name: 'Chest',
            rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
            widthCm: '1',
            heightCm: '1',
            methodIds: [libraryMethodId],
            sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: {} }],
            logoLaterAllowed: true,
          },
        ],
      },
    ],
  },
  methodBindings: {
    [libraryMethodId]: {
      catalogMethodId: libraryMethodId,
      observedVersion: '1',
      name: { source: 'catalog', value: 'Print' },
      explanation: { source: 'catalog', value: 'Full colour' },
      translations: { nl: { name: { source: 'catalog', value: 'Druk' } } },
      prices: {
        default: { source: 'catalog', value: '3.50' },
        '["chest","small"]': { source: 'catalog', value: '3.50' },
      },
      review: null,
    },
  },
});
/** The form the server's save stores for `newLibrarySetup` when the library still matches the editor's view: it adds
 * the Method's explanation and translations and the bound cell price from the binding. */
function reconciledLibrarySetup() {
  const stored = structuredClone(newLibrarySetup);
  stored.product.methods[0] = {
    ...stored.product.methods[0]!,
    explanation: 'Full colour',
    translations: { nl: { name: 'Druk' } },
  };
  stored.product.views[0]!.placements[0]!.sizes[0]!.prices[libraryMethodId] = '3.50';
  return stored;
}
/** A product with no configuration: the first publish creates, saves and then publishes. `stored` is what the save
 * persists for the draft it receives. */
function firstPublish(stored: (sent: ReturnType<typeof SelectedProductSetupSchema.parse>) => unknown) {
  const sent: string[] = [];
  let exists = false;
  let version = '1';
  let selectedSetup: unknown;
  let published = false;
  const createdDraft = {
    ...draft,
    geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', variantImages: [], placements: [] }], steps: [] },
  };
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) {
      if (!exists) return { product, config: null };
      const view = configView(version, published ? 'ACTIVE' : 'DRAFT');
      const value = {
        ...view,
        config: { ...view.config, draft: selectedSetup ? { ...draft, selectedSetup } : createdDraft },
      };
      if (published) {
        value.config.publishedSetup = selectedSetup as typeof setup;
        value.config.publication.revisionId = 'new-revision';
        value.config.publication.activeRevisionId = 'new-revision';
        value.config.publication.sourceDraftVersion = '2';
      }
      return value;
    }
    const body = JSON.parse(String(init.body));
    sent.push(`${init.method} ${body.action}`);
    if (body.action === 'create') {
      exists = true;
      return {
        kind: 'created',
        configId: 'config-1',
        draftVersion: '1',
        installationGeneration: '1',
        draft: createdDraft,
      };
    }
    if (body.action === 'save') {
      selectedSetup = stored(SelectedProductSetupSchema.parse(MerchantDraftSchema.parse(body.draft).selectedSetup));
      version = '2';
      return { kind: 'saved', draftVersion: '2' };
    }
    published = true;
    return { kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' };
  };
  return { request, sent };
}

test('#914: publishing a new unsaved setup saves and publishes it in one request, though the save fills the Method from its binding', async () => {
  const f = fixture();
  const server = firstPublish(() => reconciledLibrarySetup());
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  const view = await client.publish(newLibrarySetup);
  assert.deepEqual(server.sent, ['POST create', 'PUT save', 'POST publish']);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.equal(client.hasPending(), false);
});

test('#914: a first publish whose save changed an inherited default still stops for review, with no publish request', async () => {
  for (const change of ['binding', 'product'] as const) {
    const f = fixture();
    const server = firstPublish(() => {
      const stored = reconciledLibrarySetup();
      if (change === 'binding') {
        // The library price changed after the editor loaded it: the save applies the new inherited price.
        stored.methodBindings[libraryMethodId]!.observedVersion = '2';
        stored.methodBindings[libraryMethodId]!.prices.default = { source: 'catalog', value: '4.00' };
        stored.methodBindings[libraryMethodId]!.prices['["chest","small"]'] = { source: 'catalog', value: '4.00' };
      }
      stored.product.methods[0]!.amount = '4.00';
      stored.product.views[0]!.placements[0]!.sizes[0]!.prices[libraryMethodId] = '4.00';
      return stored;
    });
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
    });
    await client.load();
    await assert.rejects(client.publish(newLibrarySetup), /Inherited defaults changed/);
    assert.deepEqual(server.sent, ['POST create', 'PUT save']);
    assert.equal(client.hasPending(), false);
  }
});

test('#914: a value the editor sent and the save replaced from the binding still stops for review', async () => {
  for (const sent of ['cell price', 'translations', 'explanation'] as const) {
    const f = fixture();
    // The editor shows its own value, but the binding the save applies holds another.
    const sentSetup = structuredClone(newLibrarySetup);
    if (sent === 'cell price') sentSetup.product.views[0]!.placements[0]!.sizes[0]!.prices[libraryMethodId] = '5.00';
    else if (sent === 'translations') sentSetup.product.methods[0]!.translations = { nl: { name: 'Bedrukking' } };
    else sentSetup.product.methods[0]!.explanation = 'Mine';
    const server = firstPublish(() => reconciledLibrarySetup());
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
    });
    await client.load();
    await assert.rejects(client.publish(sentSetup), /Inherited defaults changed/);
    assert.deepEqual(server.sent, ['POST create', 'PUT save']);
  }
});

test('a status read that observed the product before its create commits does not close a first publish', async () => {
  const f = fixture();
  const server = firstPublish(() => setup);
  const sent: string[] = [];
  let denied = 0;
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading!: Promise<unknown>;
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    onDenied: () => {
      denied++;
    },
    request: async (path, init) => {
      if (path.endsWith('preferences')) return server.request(path, init);
      sent.push(init ? `${init.method} ${JSON.parse(String(init.body)).action}` : 'GET config');
      if (init?.method === 'PUT') {
        // The create has answered: only now does the status read's answer from before it arrive.
        release();
        await reading.catch(() => undefined);
      }
      const answer = await server.request(path, init);
      if (hold && !init) {
        hold = false;
        await gate;
      }
      return answer;
    },
  });
  await client.load();
  sent.length = 0;
  hold = true;
  reading = client.peek();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ['GET config'], 'the status read is in flight before the publish is confirmed');
  const view = await client.publish(setup);
  assert.equal(denied, 0);
  assert.equal(view.config?.publication.state, 'ACTIVE');
  // A save answer without its view is read back; the 202 ACTIVE answer for this revision needs no read (#656).
  assert.deepEqual(sent.slice(1), ['POST create', 'PUT save', 'GET config', 'POST publish']);
  assert.equal(await reading, null, 'the observation from before the write is discarded');
  assert.equal(client.hasPending(), false);
});

test('a status read that a write overtakes during its preferences read sends no config read', async () => {
  const f = fixture();
  const server = firstPublish(() => setup);
  let configReads = 0;
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    request: async (path, init) => {
      if (path.endsWith('preferences') && hold) {
        hold = false;
        await gate;
      }
      if (path.endsWith('config') && !init) configReads++;
      return server.request(path, init);
    },
  });
  await client.load();
  hold = true;
  const reading = client.peek();
  await client.publish(setup);
  const before = configReads;
  release();
  assert.equal(await reading, null);
  assert.equal(configReads, before);
});

test('a status read sent after the create still closes the editor on another configuration or installation', async () => {
  for (const changed of [{ configId: 'config-2' }, { installationGeneration: '2' }, null]) {
    const f = fixture();
    const server = firstPublish(() => setup);
    let denied = 0;
    let observe = false;
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      newKey: () => key,
      onDenied: () => {
        denied++;
      },
      request: async (path, init) => {
        if (observe && !init && path.endsWith('config')) {
          observe = false;
          const answer = configView();
          return { ...answer, config: changed && { ...answer.config, ...changed } };
        }
        if (init?.method === 'PUT') {
          // Sent after the create answered, so the created configuration is what it must show.
          observe = true;
          await assert.rejects(client.peek(), /Product installation changed/);
        }
        return server.request(path, init);
      },
    });
    await client.load();
    await assert.rejects(client.publish(setup), /no longer available/);
    assert.equal(denied, 1);
    assert.deepEqual(server.sent, ['POST create', 'PUT save'], 'the save already sent is not followed by a publish');
  }
});

/** #656 S6: a configured product whose save answers with its saved view when asked (X-Insignia-Save-Result: view),
 * and whose publish answers `answer`. Every request is logged, reads included. */
function viewSavingServer(
  answer: { kind: 'accepted'; state: string; revisionId?: string } = {
    kind: 'accepted',
    state: 'ACTIVE',
    revisionId: 'new-revision',
  },
  options: {
    saveView?: (view: ReturnType<typeof configView>) => unknown;
    readback?: (version: string) => unknown;
  } = {},
) {
  const log: string[] = [];
  const saveHeaders: (string | null)[] = [];
  let version = '1';
  let published = false;
  const serverView = () => {
    const view = configView(version, published && answer.state === 'ACTIVE' ? 'ACTIVE' : 'DRAFT');
    if (published) {
      Object.assign(view.config.publication, {
        state: answer.state,
        revisionId: 'new-revision',
        activeRevisionId: answer.state === 'ACTIVE' ? 'new-revision' : null,
        sourceDraftVersion: version,
        requestKey: `${key}:publish`,
      });
    }
    return view;
  };
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) {
      log.push('GET preferences');
      return preferences;
    }
    if (!init) {
      log.push('GET config');
      return options.readback ? options.readback(version) : serverView();
    }
    const body = JSON.parse(String(init.body));
    log.push(`${init.method} ${body.action}`);
    if (body.action === 'save') {
      saveHeaders.push(new Headers(init.headers).get('X-Insignia-Save-Result'));
      version = String(Number(version) + 1);
      const view = serverView();
      return { kind: 'saved', draftVersion: version, view: options.saveView ? options.saveView(view) : view };
    }
    if (body.action === 'reconcile') return { kind: 'resolved', publicationRecorded: true };
    published = true;
    return answer;
  };
  return { request, log, saveHeaders, serverView };
}

test('#656: Publish sends the save and then the publish, with no read in between or after a 202 ACTIVE answer', async () => {
  const f = fixture();
  const server = viewSavingServer();
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  server.log.length = 0;
  const view = await client.publish(setup);
  assert.deepEqual(server.log, ['PUT save', 'POST publish']);
  assert.deepEqual(server.saveHeaders, ['view'], 'the save asks for its saved view');
  assert.equal(view.config?.draftVersion, '2');
  assert.equal(view.config?.publication.state, 'ACTIVE');
  assert.equal(view.config?.publication.revisionId, 'new-revision');
  assert.equal(view.config?.publication.activeRevisionId, 'new-revision');
  assert.equal(view.config?.publication.sourceDraftVersion, '2');
  assert.equal(view.config?.publication.requestKey, `${key}:publish`);
  assert.deepEqual(view.config?.publishedSetup, setup, 'the published setup is the saved one the server published');
  assert.equal(client.hasPending(), false, 'the authoritative answer settles the publish');
});

test('#656: a plain save that answers with its view sends no readback', async () => {
  const f = fixture();
  const server = viewSavingServer();
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  server.log.length = 0;
  const view = await client.save(setup);
  assert.deepEqual(server.log, ['PUT save']);
  assert.equal(view.config?.draftVersion, '2');
  assert.equal(client.hasPending(), false);
  assert.equal(client.isUnverified(), false);
});

test('#656: a saved view that shows another save, or blocked eligibility, stops before any publish, with no readback', async () => {
  for (const change of ['newer save', 'eligibility'] as const) {
    const f = fixture();
    const server = viewSavingServer(undefined, {
      saveView: (view) =>
        change === 'newer save'
          ? { ...view, config: { ...view.config, draftVersion: '7' } }
          : { ...view, config: { ...view.config, publishEligibility: { allowed: false, reason: 'Plan required' } } },
    });
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
    });
    await client.load();
    server.log.length = 0;
    await assert.rejects(
      client.publish(setup),
      change === 'newer save' ? /Inherited defaults changed/ : /Plan required/,
    );
    assert.deepEqual(server.log, ['PUT save'], change);
    assert.equal(client.hasPending(), false, change);
  }
});

test('#656: a publish answer other than ACTIVE for this revision reads the product back and never shows it published', async () => {
  for (const answer of [
    { kind: 'accepted' as const, state: 'CONFLICT', revisionId: 'new-revision' },
    { kind: 'accepted' as const, state: 'FAILED', revisionId: 'new-revision' },
    // An answer without its revision cannot identify this request: only the read can settle it.
    { kind: 'accepted' as const, state: 'ACTIVE' },
  ]) {
    const f = fixture();
    const server = viewSavingServer(answer);
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
      wait: async () => {},
    });
    await client.load();
    server.log.length = 0;
    const view = await client.publish(setup);
    assert.deepEqual(server.log.slice(0, 3), ['PUT save', 'POST publish', 'GET config'], answer.state);
    assert.equal(view.config?.publication.state, answer.state, 'the server read decides');
    if (answer.state !== 'ACTIVE') {
      assert.notEqual(view.config?.publication.activeRevisionId, 'new-revision');
      assert.equal(client.hasPending(), false, `${answer.state}: custody follows the read`);
    }
  }
});

test('#656: a 202 ACTIVE for a revision the read later contradicts is settled only by that answer, never by an older read', async () => {
  const f = fixture();
  // A save view from before this publish (an older ACTIVE revision) must not stand in for the answer.
  const server = viewSavingServer(undefined, { saveView: () => configView('2', 'ACTIVE') });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  const view = await client.publish(setup);
  assert.equal(view.config?.publication.revisionId, 'new-revision');
  assert.equal(view.config?.publication.activeRevisionId, 'new-revision');
});

test('#656: the status read after a publish settled by its answer adopts the server view', async () => {
  const f = fixture();
  const server = viewSavingServer();
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request: server.request,
    newKey: () => key,
  });
  await client.load();
  await client.publish(setup);
  const fresh = await client.peek();
  assert.ok(fresh);
  assert.equal(client.adoptObservation(fresh), true);
  assert.equal(fresh.config?.publication.state, 'ACTIVE');
  assert.equal(client.hasPending(), false);
});

test('#656: a save during the status read after a settled publish wins; the late read is discarded', async () => {
  const f = fixture();
  const server = viewSavingServer();
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: (() => {
      let n = 0;
      return () => `11111111-1111-4111-8111-11111111111${n++}`;
    })(),
    request: async (path, init) => {
      if (hold && !init && path.endsWith('config')) {
        hold = false;
        const stale = server.serverView();
        await gate;
        return stale;
      }
      return server.request(path, init);
    },
  });
  await client.load();
  await client.publish(setup);
  hold = true;
  const reading = client.peek();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const saved = await client.save({ ...setup, product: { ...setup.product, title: 'Renamed' } });
  assert.equal(saved.config?.draftVersion, '3');
  release();
  const late = await reading;
  assert.equal(late, null, 'a write overtook the read');
  assert.equal(client.adoptObservation(late), false);
  // The next save builds on the newer save, not on the discarded read.
  server.log.length = 0;
  const next = await client.save({ ...setup, product: { ...setup.product, title: 'Renamed again' } });
  assert.equal(next.config?.draftVersion, '4');
});

test('#656: a failed status read after a settled publish leaves it published, and the next save builds on it', async () => {
  const f = fixture();
  const server = viewSavingServer();
  let fail = false;
  const bodies: Record<string, unknown>[] = [];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: (() => {
      let n = 0;
      return () => `11111111-1111-4111-8111-11111111111${n++}`;
    })(),
    request: async (path, init) => {
      if (fail && !init && path.endsWith('config')) throw Object.assign(new Error('Unavailable'), { status: 503 });
      if (init) bodies.push(JSON.parse(String(init.body)));
      return server.request(path, init);
    },
  });
  await client.load();
  await client.publish(setup);
  fail = true;
  await assert.rejects(client.peek(), /Unavailable/);
  assert.equal(client.hasPending(), false);
  fail = false;
  await client.save({ ...setup, product: { ...setup.product, title: 'Renamed' } });
  assert.equal(bodies.at(-1)?.draftVersion, '2', 'the save after the publish uses the published draft version');
});

test('#656: a Retry after another tab saved a newer draft reads the product back instead of settling from the answer', async () => {
  const f = fixture();
  const log: string[] = [];
  let version = '1';
  let lose = true;
  let published = false;
  const otherSetup = { ...setup, product: { ...setup.product, title: 'Saved in another tab' } };
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) {
      log.push('GET config');
      const view = configView(version, published ? 'ACTIVE' : 'DRAFT');
      if (version === '3') view.config.draft = { ...draft, selectedSetup: otherSetup };
      if (published)
        Object.assign(view.config.publication, {
          revisionId: 'new-revision',
          activeRevisionId: 'new-revision',
          sourceDraftVersion: '2',
          requestKey: `${key}:publish`,
        });
      return view;
    }
    const body = JSON.parse(String(init.body));
    log.push(`${init.method} ${body.action}`);
    if (body.action === 'save') {
      version = '2';
      return { kind: 'saved', draftVersion: '2', view: configView('2') };
    }
    if (body.action === 'reconcile') return { kind: 'resolved', publicationRecorded: true };
    if (lose) {
      lose = false;
      throw Object.assign(new Error('Reply lost'), { status: 503 });
    }
    published = true;
    // The stored result for this key: the revision published from draft version 2.
    return { kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' };
  };
  const first = createSelectedProductClient({ productId: product.id, storage: f.storage, request, newKey: () => key });
  await first.load();
  await assert.rejects(first.publish(setup), /Reply lost/);
  assert.equal(first.hasPendingPublication(), true);
  // Another tab saves draft version 3; the merchant reloads and retries the recorded publish.
  version = '3';
  const reloaded = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request,
    newKey: () => {
      throw new Error('Must reuse original identity');
    },
  });
  await reloaded.load();
  log.length = 0;
  const view = await reloaded.retry();
  assert.deepEqual(log, ['POST publish', 'GET config'], 'the editor no longer holds the saved draft: read it back');
  assert.equal(view.config?.draftVersion, '3');
  assert.deepEqual(view.config?.draft, { ...draft, selectedSetup: otherSetup }, 'the newer draft is kept as read');
  assert.equal(view.config?.publication.sourceDraftVersion, '2');
  assert.equal(reloaded.hasPending(), false, 'the read settles the recorded request');
});

test('#656: a Retry whose ACTIVE answer names another revision than the one recorded for its key reads the product back', async () => {
  const f = fixture();
  const log: string[] = [];
  let answer: { state: string; revisionId: string } = { state: 'REMOTE_PENDING', revisionId: 'new-revision' };
  let published = false;
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return preferences;
    if (!init) {
      log.push('GET config');
      const view = configView(published ? '2' : '1');
      if (published)
        Object.assign(view.config.publication, {
          state: 'REMOTE_PENDING',
          revisionId: 'new-revision',
          sourceDraftVersion: '2',
          requestKey: `${key}:publish`,
        });
      return view;
    }
    const body = JSON.parse(String(init.body));
    log.push(`${init.method} ${body.action}`);
    if (body.action === 'save') return { kind: 'saved', draftVersion: '2', view: configView('2') };
    published = true;
    return { kind: 'accepted', ...answer };
  };
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    request,
    newKey: () => key,
    now: (() => {
      let clock = 0;
      return () => (clock += 10 * 60_000);
    })(),
    wait: async () => {},
  });
  await client.load();
  await assert.rejects(client.publish(setup), /still in progress/);
  const stored = JSON.parse(f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`)!);
  assert.equal(stored.acceptedRevisionId, 'new-revision');
  answer = { state: 'ACTIVE', revisionId: 'other-revision' };
  log.length = 0;
  const view = await client.retry().catch((error: unknown) => error);
  assert.deepEqual(log.slice(0, 2), ['POST publish', 'GET config'], 'an answer for another revision is read back');
  assert.notEqual(
    (view as { config?: { publication: { activeRevisionId: string | null } } }).config?.publication.activeRevisionId,
    'other-revision',
    'never shown published from that answer',
  );
});

test('#656: a saved view naming another product or installation stops the publish before it is sent', async () => {
  for (const changed of ['product', 'installation'] as const) {
    const f = fixture();
    const server = viewSavingServer(undefined, {
      saveView: (view) =>
        changed === 'product'
          ? { ...view, product: { ...view.product, id: 'gid://shopify/Product/222' } }
          : { ...view, config: { ...view.config, installationGeneration: '2' } },
    });
    const client = createSelectedProductClient({
      productId: product.id,
      storage: f.storage,
      request: server.request,
      newKey: () => key,
    });
    await client.load();
    server.log.length = 0;
    await assert.rejects(
      client.publish(setup),
      changed === 'product' ? /Product identity changed/ : /Product installation changed/,
    );
    assert.deepEqual(server.log, ['PUT save'], `${changed}: no publish request`);
    if (changed === 'installation')
      await assert.rejects(client.load(), /no longer available/, 'the editor is disposed');
  }
});

/** #1161: a product whose publish stopped in another tab; it was sent for draft version 2, and version 3 was saved since. */
function stoppedElsewhere(publication: object = {}, canEdit = true) {
  const f = fixture();
  const sent: { key: string | null; authority: string | null; body: unknown; resendValidityMs?: number }[] = [];
  const answers: object[] = [];
  const waits: number[] = [];
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => {
      throw new Error('Must reuse original identity');
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    request: async (path, init, resendValidityMs) => {
      if (path.endsWith('preferences')) return { ...preferences, canEdit };
      if (init) {
        const headers = new Headers(init.headers);
        sent.push({
          key: headers.get('Idempotency-Key'),
          authority: headers.get('X-Insignia-Setup-Authority'),
          body: JSON.parse(String(init.body)),
          ...(resendValidityMs ? { resendValidityMs } : {}),
        });
        return answers.shift() ?? { kind: 'accepted', state: 'ACTIVE', revisionId: 'stopped-revision' };
      }
      const value = configView('3');
      Object.assign(value.config.publication, {
        state: 'REMOTE_PENDING',
        revisionId: 'stopped-revision',
        sourceDraftVersion: '2',
        requestKey: 'original:publish',
        quiet: true,
        ...publication,
      });
      return value;
    },
  });
  const custody = () => f.storage.getItem(`insignia:selected-product-write:v1:${preferences.shop}:${product.id}`);
  return { client, sent, answers, waits, custody };
}

test('#1161: any tab continues a stopped publish with its original key and draft version, and takes no custody', async () => {
  const f = stoppedElsewhere();
  await f.client.load();
  const before = f.client.view();
  f.answers.push({ kind: 'resend', minimumValidityMs: 30000, retryAfterMs: 20_000 });
  await f.client.continueStopped();
  assert.deepEqual(f.waits, [20_000], 'a stopping server asks for a wait first');
  const request = {
    key: 'original:publish',
    authority: preferences.authority,
    body: { action: 'publish', configId: before?.config?.configId, draftVersion: '2' },
  };
  assert.deepEqual(f.sent, [request, { ...request, resendValidityMs: 30000 }]);
  assert.equal(f.custody(), null);
  assert.equal(f.client.view(), before, 'the draft this tab holds is untouched');
});

test('#1161: a continued publish the server leaves in progress is sent again while it still shows it', async () => {
  const waiting = { kind: 'accepted', state: 'ACTIVATION_WAITING_RELEASE', revisionId: 'stopped-revision' };
  const f = stoppedElsewhere();
  await f.client.load();
  const before = f.client.view();
  f.answers.push(waiting, waiting);
  await f.client.continueStopped();
  assert.equal(f.sent.length, 3, 'until the server answered ACTIVE');
  assert.equal(f.client.view(), before, 'the reads in between replace no draft');
  // Another tab finished it, or it ended: the read says so and nothing is sent again.
  for (const state of ['ACTIVE', 'FAILED'] as const) {
    const publication: { state?: string } = {};
    const other = stoppedElsewhere(publication);
    await other.client.load();
    publication.state = state;
    other.answers.push(waiting);
    await other.client.continueStopped();
    assert.equal(other.sent.length, 1, state);
  }
});

test('#1161: after the wait a stopping server asks for, Continue sends nothing for a publish that ended or was replaced', async () => {
  const resend = { kind: 'resend', minimumValidityMs: 30000, retryAfterMs: 20_000 };
  for (const [change, sends] of [
    [{}, 2],
    [{ requestKey: 'newer:publish' }, 1],
    [{ state: 'ACTIVE' }, 1],
  ] as const) {
    const publication: object = {};
    const f = stoppedElsewhere(publication);
    await f.client.load();
    Object.assign(publication, change);
    f.answers.push(resend);
    if (sends === 2) await f.client.continueStopped();
    else await assert.rejects(f.client.continueStopped(), /ended or was replaced/);
    assert.deepEqual(f.waits, [20_000]);
    assert.equal(f.sent.length, sends, JSON.stringify(change));
  }
});

test('#1161: a publish that is running or ended, or a read-only tab, sends nothing', async () => {
  for (const [publication, canEdit] of [
    [{ quiet: false }, true],
    [{ state: 'CONFLICT' }, true],
    [{}, false],
  ] as const) {
    const f = stoppedElsewhere(publication, canEdit);
    await f.client.load();
    await assert.rejects(f.client.continueStopped(), /No stopped publication/);
    assert.deepEqual(f.sent, []);
  }
});

test('a write that Shopify was too busy for leaves nothing pending, and the next one is a new request', async () => {
  for (const [script, configured] of [
    [{ save: ['busy'] }, true],
    [{ create: ['busy'] }, false],
    [{ save: ['busy'] }, false],
    [{ publish: ['busy'] }, true],
  ] satisfies [Parameters<typeof scriptedSession>[0], boolean][]) {
    const server = scriptedSession(script, configured);
    const { client, storage } = session(server);
    await client.load();
    await assert.rejects(client.publish(setup), { code: 'BUSY' });
    assert.equal(storage.getItem(custodyKey), null);
    assert.equal(server.sent.includes('POST reconcile'), false);
    server.sent.length = 0;
    // Not answered to the end here; it is sent, which is what the merchant's next click needs.
    await client.save(setup);
    assert.equal(server.sent.includes('PUT save'), true);
    assert.equal(client.hasPending(), false);
  }
});
test('BUSY for a key that may have had an effect keeps the write for Retry', async () => {
  // Busy halfway through a publish, and busy again when a save whose answer was lost is sent again.
  const halfway = session(scriptedSession({ publish: ['resend', 'busy'] }));
  await halfway.client.load();
  await assert.rejects(halfway.client.publish(setup), { code: 'BUSY' });
  assert.equal(halfway.client.hasPendingPublication(), true);

  const lost = session(scriptedSession({ save: ['network', 'network', 'busy'] }));
  await lost.client.load();
  await assert.rejects(lost.client.save(setup), /Failed to fetch/);
  await assert.rejects(lost.client.retry(), { code: 'BUSY' });
  assert.equal(lost.client.hasPending(), true);
});
test('a publish whose saved draft could not be read back while Shopify was busy stays for Retry', async () => {
  const server = scriptedSession({});
  let busy = false;
  const { client } = session({
    request: async (path, init) => {
      if (busy && !init && path.endsWith('config'))
        throw Object.assign(new Error('Busy'), { status: 409, code: 'BUSY' });
      if (String(init?.body).includes('"reconcile"')) return { kind: 'resolved' };
      const answer = await server.request(path, init);
      busy = init?.method === 'PUT';
      return answer;
    },
  });
  await client.load();
  await assert.rejects(client.publish(setup), { code: 'BUSY' });
  assert.equal(client.hasPending(), true);
});

/**
 * #1283: a server that does each request once per idempotency key and refuses a save of an older draft, like the real
 * one. `lose` answers the next writes with nothing: the request never `arrived`, or only its answer was lost.
 */
function realServer(exists = true) {
  let stored = exists ? { version: 1, draft: { ...draft, selectedSetup: setup } as typeof draft } : null;
  const receipts = new Map<string, { status: number; body: object }>();
  const outages: ({ arrives: boolean; status?: number } | null)[] = [];
  const sent: string[] = [];
  const waits: number[] = [];
  let canEdit = true;
  let publications = 0;
  let whileWaiting = () => {};
  let lostReads = 0;
  let busyPublish = false;
  let lostReconciles = 0;
  const view = () => {
    if (!stored) return { product, config: null };
    const value = configView(String(stored.version), publications ? 'ACTIVE' : 'DRAFT');
    value.config.draft = structuredClone(stored.draft) as typeof value.config.draft;
    return value;
  };
  function answer(body: { action: string; draftVersion?: string; draft?: typeof draft; operationKey?: string }) {
    if (body.action === 'create') {
      if (stored) return { status: 409, body: { noEffect: true } };
      stored = { version: 1, draft };
      return {
        status: 200,
        body: { kind: 'created', configId: 'config-1', draftVersion: '1', installationGeneration: '1', draft },
      };
    }
    if (body.action === 'save') {
      if (!stored || String(stored.version) !== body.draftVersion) return { status: 409, body: { noEffect: true } };
      stored = { version: stored.version + 1, draft: body.draft! };
      return { status: 200, body: { kind: 'saved', draftVersion: String(stored.version) } };
    }
    publications++;
    return { status: 200, body: { kind: 'accepted', state: 'ACTIVE', revisionId: 'new-revision' } };
  }
  const request = async (path: string, init?: RequestInit) => {
    if (path.endsWith('preferences')) return { ...preferences, canEdit };
    if (!init) {
      if (lostReads-- > 0) throw new TypeError('Failed to fetch');
      return view();
    }
    const body = JSON.parse(String(init.body));
    const id = new Headers(init.headers).get('Idempotency-Key')!;
    if (body.action === 'reconcile') {
      sent.push('reconcile');
      const operation = `${body.operationKey}:${body.stage}`;
      if (!receipts.has(operation)) receipts.set(operation, { status: 409, body: { noEffect: true } });
      if (lostReconciles-- > 0) throw new TypeError('Failed to fetch');
      return { kind: 'resolved' };
    }
    sent.push(`${body.action} ${id.slice(0, 1)}`);
    const outage = outages.shift();
    if (outage && !outage.arrives) throw Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
    if (!canEdit)
      throw Object.assign(new Error('Edit permission required'), { status: 403, code: 'EDIT_PERMISSION_REQUIRED' });
    if (busyPublish && body.action === 'publish') throw Object.assign(new Error('Busy'), { status: 503, code: 'BUSY' });
    if (!receipts.has(id)) receipts.set(id, answer(body));
    const receipt = receipts.get(id)!;
    if (outage)
      throw outage.status
        ? Object.assign(new Error('Unavailable'), { status: outage.status })
        : Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
    if (receipt.status !== 200) throw Object.assign(new Error('Refused'), receipt.body, { status: receipt.status });
    return body.action === 'save' ? { ...receipt.body, view: view() } : receipt.body;
  };
  const keys = ['1', '2', '3', '4'].map((digit) => key.replaceAll('1', digit));
  return {
    sent,
    waits,
    lose: (arrives: boolean, times = 2, status?: number) => {
      for (let index = 0; index < times; index++) outages.push({ arrives, status });
    },
    /** The write after the ones lost so far is answered. */
    answerNext: () => outages.push(null),
    title: () => stored?.draft.selectedSetup?.product.title,
    version: () => stored?.version,
    publications: () => publications,
    colleagueSaves: () => {
      stored = { version: stored!.version + 1, draft: { ...draft, selectedSetup: titled('Colleague') } };
    },
    setCanEdit: (value: boolean) => {
      canEdit = value;
    },
    client: (storage = fixture().storage) =>
      createSelectedProductClient({
        productId: product.id,
        storage,
        request,
        newKey: () => keys.shift()!,
        wait: async (ms) => {
          waits.push(ms);
          whileWaiting();
        },
      }),
    busyPublish: () => {
      busyPublish = true;
    },
    loseReads: (times: number) => {
      lostReads = times;
    },
    /** The next reconciles arrive, but their answers are lost. */
    loseReconciles: (times: number) => {
      lostReconciles = times;
    },
    whileWaiting: (action: () => void) => {
      whileWaiting = action;
    },
  };
}
const titled = (title: string) => ({ ...setup, product: { ...setup.product, title } });

for (const arrives of [true, false]) {
  const saveA = arrives ? 'a save that arrived' : 'a save that never arrived';
  for (const status of arrives ? [undefined, 500, 503] : [undefined])
    test(`#1283: ${saveA} (${status ?? 'no answer'}) is sent once more by itself and stored once`, async () => {
      const server = realServer();
      const client = server.client();
      await client.load();
      server.lose(arrives, 1, status);
      const view = await client.save(titled('A'));
      assert.deepEqual(server.sent, ['save 1', 'save 1']);
      assert.deepEqual(server.waits, [2000]);
      assert.equal(view.config?.draftVersion, '2');
      assert.equal(server.version(), 2, 'one draft version added');
      assert.equal(client.hasPending(), false);
    });

  test(`#1283: after ${saveA}, the next save settles it first and ends at the newer edits`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')), /Failed to fetch/);
    assert.equal(client.hasUnsettledSave(), true);
    const settled: unknown[] = [];
    await client.save(titled('B'), (view) => settled.push(view.config?.draftVersion));
    assert.deepEqual(server.sent, ['save 1', 'save 1', 'save 1', 'save 2']);
    assert.deepEqual(settled, ['2']);
    assert.equal(server.title(), 'B');
    assert.equal(server.version(), 3);
    assert.equal(client.hasPending(), false);
  });

  test(`#1283: after ${saveA}, saving the original again stores the original`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    await client.save(setup);
    assert.equal(server.title(), setup.product.title);
  });

  test(`#1283: after ${saveA}, the same save again adds no second version`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    await client.save(titled('A'));
    assert.equal(server.version(), 2);
  });

  test(`#1283: after ${saveA}, a colleague's save is never overwritten`, async () => {
    for (const write of ['save', 'publish'] as const)
      for (const next of ['A', 'B']) {
        const server = realServer();
        const client = server.client();
        await client.load();
        server.lose(arrives);
        await assert.rejects(client.save(titled('A')));
        server.colleagueSaves();
        await assert.rejects(client[write](titled(next)), { status: 409 }, `${write} ${next}`);
        assert.equal(client.hasPending(), false);
        await assert.rejects(client.save(titled(next)), 'a second click changes nothing either');
        assert.equal(server.title(), 'Colleague');
        assert.equal(server.publications(), 0);
      }
  });

  test(`#1283: after ${saveA}, publishing settles it and publishes once`, async () => {
    for (const next of ['A', 'B']) {
      const server = realServer();
      const client = server.client();
      await client.load();
      server.lose(arrives);
      await assert.rejects(client.save(titled('A')));
      server.sent.length = 0;
      await client.publish(titled(next));
      assert.deepEqual(server.sent, next === 'A' ? ['save 1', 'publish 1'] : ['save 1', 'save 2', 'publish 2']);
      assert.equal(server.title(), next);
      assert.equal(server.publications(), 1);
    }
  });

  test(`#1283: after ${saveA} for a publish, saving never publishes`, async () => {
    for (const next of ['A', 'B']) {
      const server = realServer();
      const client = server.client();
      await client.load();
      server.lose(arrives);
      await assert.rejects(client.publish(titled('A')));
      await client.save(titled(next));
      assert.equal(server.title(), next);
      assert.equal(server.publications(), 0);
    }
  });

  test(`#1283: after ${saveA}, giving it up returns the stored draft, and it cannot arrive later`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    const view = await client.abandonSave();
    assert.equal(view.config?.draftVersion, arrives ? '2' : '1');
    assert.equal(server.sent.at(-1), 'reconcile');
    assert.equal(client.hasPending(), false);
  });

  test(`#1283: after ${saveA} and a Discard whose answer is lost, the next save is stored`, async () => {
    for (const write of ['save', 'publish'] as const)
      for (const next of ['A', 'B'])
        for (const colleague of [false, true]) {
          const server = realServer();
          const client = server.client();
          await client.load();
          server.lose(arrives);
          await assert.rejects(client.save(titled('A')));
          server.loseReconciles(1);
          await assert.rejects(client.abandonSave(), /Failed to fetch/);
          assert.equal(client.hasUnsettledSave(), true);
          if (colleague) {
            server.colleagueSaves();
            await assert.rejects(client[write](titled(next)), { status: 409 });
          } else await client[write](titled(next));
          assert.equal(server.title(), colleague ? 'Colleague' : next, `${write} ${next}`);
          assert.equal(server.publications(), write === 'publish' && !colleague ? 1 : 0);
          assert.equal(client.hasPending(), false);
        }
  });

  test(`#1283: after ${saveA}, a Discard that can't read the stored draft can be repeated`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    server.loseReads(1);
    await assert.rejects(client.abandonSave(), /Failed to fetch/);
    assert.equal(client.hasUnsettledSave(), true, 'the next Discard asks the server again');
    const view = await client.abandonSave();
    assert.equal(view.config?.draftVersion, arrives ? '2' : '1');
    assert.equal(client.hasPending(), false);
  });

  test(`#1283: after ${saveA}, a Discard whose draft can't be shown can be repeated and hides no colleague`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    server.colleagueSaves();
    await assert.rejects(
      client.abandonSave(() => Promise.reject(new Error('A photo did not load'))),
      /A photo did not load/,
    );
    assert.equal(client.hasUnsettledSave(), true, 'the next Discard asks the server again');
    await assert.rejects(client.save(titled('B')), { status: 409 });
    assert.equal(server.title(), 'Colleague');
  });

  test(`#1283: after ${saveA}, a publish Shopify is too busy for leaves nothing pending`, async () => {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    server.busyPublish();
    await assert.rejects(client.publish(titled('A')), { code: 'BUSY' });
    assert.equal(server.title(), 'A');
    assert.equal(client.hasPending(), false);
  });

  test(`#1283: after ${saveA}, another page finishes only that save, also one that was to be published`, async () => {
    for (const write of ['save', 'publish'] as const) {
      const server = realServer();
      const { storage } = fixture();
      const first = server.client(storage);
      await first.load();
      server.lose(arrives);
      await assert.rejects(first[write](titled('A')));
      const second = server.client(storage);
      await second.load();
      assert.equal(second.hasUnsettledSave(), false, 'its edits are not on this page');
      assert.equal((await second.retry()).config?.draftVersion, '2');
      assert.equal(server.title(), 'A');
      assert.equal(second.hasPending(), false);
      assert.equal(server.publications(), 0);
    }
  });

  test(`#1283: a first save whose create ${arrives ? 'arrived' : 'never arrived'} makes one setup`, async () => {
    const server = realServer(false);
    const client = server.client();
    await client.load();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')));
    await client.save(titled('B'));
    assert.deepEqual(server.sent, ['create 1', 'create 1', 'create 1', 'save 1', 'save 2']);
    assert.equal(server.title(), 'B');
    assert.equal(client.hasPending(), false);
  });
}

test('#1283: a first save whose second step got no answer is continued, not created again', async () => {
  for (const arrives of [true, false]) {
    const server = realServer(false);
    const client = server.client();
    await client.load();
    server.lose(true, 1);
    server.answerNext();
    server.lose(arrives);
    await assert.rejects(client.save(titled('A')), /Failed to fetch/);
    await client.save(titled('B'));
    assert.deepEqual(server.sent, ['create 1', 'create 1', 'save 1', 'save 1', 'save 1', 'save 2']);
    assert.equal(server.title(), 'B');
  }
});

test('#1283: a colleague who saves between the two tries of a publish is not overwritten and replaces nothing here', async () => {
  for (const arrives of [true, false]) {
    const server = realServer();
    const client = server.client();
    await client.load();
    server.lose(arrives, 1);
    server.whileWaiting(server.colleagueSaves);
    await assert.rejects(client.publish(titled('A')), { status: 409 });
    assert.equal(server.title(), 'Colleague');
    assert.equal(server.publications(), 0);
    assert.equal(client.hasPending(), false);
  }
});

test('#1283: a page open for longer than an hour still settles its own save', async () => {
  let now = 0;
  const { storage } = fixture();
  const answers = ['network', 'network'] as ('network' | 'ok')[];
  const server = scriptedSession({ save: answers });
  const client = createSelectedProductClient({
    productId: product.id,
    storage,
    request: server.request,
    newKey: () => key,
    now: () => now,
    wait: async () => undefined,
  });
  await client.load();
  await assert.rejects(client.save(setup));
  now = 2 * 60 * 60 * 1000;
  assert.equal(client.hasUnsettledSave(), true);
  await client.save(setup);
  assert.equal(client.hasPending(), false);
});

test('#1283: a publish without an answer is never sent again by itself', async () => {
  for (const answer of ['network', 503] as const) {
    let publishes = 0;
    const server = scriptedSession({});
    const { client } = session({
      request: async (path, init) => {
        if (!String(init?.body).includes('"publish"')) return server.request(path, init);
        publishes++;
        throw answer === 'network'
          ? Object.assign(new TypeError('Failed to fetch'), { dispatched: true })
          : Object.assign(new Error('Unavailable'), { status: 503 });
      },
    });
    await client.load();
    await assert.rejects(client.publish(setup));
    assert.equal(publishes, 1);
    assert.equal(client.hasPendingPublication(), true);
    assert.equal(client.hasUnsettledSave(), false);
    await assert.rejects(client.save(setup), /original pending publication/);
  }
});

test('#1283: edit permission lost on the repeated send keeps the unsettled save', async () => {
  const server = scriptedSession({ save: ['network', 'permission'] });
  const { client, events } = session(server);
  await client.load();
  await assert.rejects(client.save(setup), /Edit permission required/);
  assert.deepEqual(events.permission, [false]);
  assert.equal(events.denied, 0);
  assert.equal(client.hasUnsettledSave(), true);
});

test('#1331: a lost publish answer still settles after a saved method price gave the product a newer version', async () => {
  for (const state of ['ACTIVE', 'FAILED'] as const) {
    const f = fixture();
    let sent = 0;
    const request = async (path: string, init?: RequestInit) => {
      if (path.endsWith('preferences')) return preferences;
      if (!init) {
        const view = configView(sent ? '3' : '1');
        // The price version keeps the finished request's key; an ended request's key is gone.
        if (sent)
          Object.assign(view.config, {
            publishedSetup: setup,
            publication: {
              ...view.config.publication,
              state: 'ACTIVE',
              revisionId: 'price-revision',
              activeRevisionId: 'price-revision',
              sourceDraftVersion: '3',
              requestKey: state === 'ACTIVE' ? `${key}:publish` : null,
            },
          });
        return view;
      }
      if (JSON.parse(String(init.body)).action === 'save')
        return { kind: 'saved', draftVersion: '2', view: configView('2') };
      if (!sent++) throw new Error('Reply lost after commit');
      return { kind: 'accepted', state, revisionId: 'own-revision' };
    };
    const open = () =>
      createSelectedProductClient({ productId: product.id, storage: f.storage, request, newKey: () => key });
    const first = open();
    await first.load();
    await assert.rejects(first.publish(setup), /Reply lost/);
    const reopened = open();
    await reopened.load();
    const view = reopened.hasPending() ? await reopened.retry() : reopened.view();
    assert.equal(view?.config?.publication.state, state);
    assert.equal(reopened.hasPending(), false, state);
  }
});

test('#1284: only a later version of the same configuration, with nothing pending, can replace the held draft', async () => {
  const f = fixture();
  const server = scriptedSession({ save: ['network', 'network'] });
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    wait: async () => undefined,
    request: async (path, init) =>
      init || path.endsWith('preferences') ? server.request(path, init) : configView('9'),
  });
  await client.load();
  const other = (change: object) => {
    const view = configView('10');
    Object.assign(view.config, change);
    return view;
  };
  for (const refused of [
    configView('9'),
    configView('8'),
    other({ configId: 'another' }),
    other({ installationGeneration: '7' }),
    { ...configView('10'), config: null },
  ])
    assert.equal(client.adoptNewer(refused), false);
  assert.equal(client.view()?.config?.draftVersion, '9');
  assert.equal(client.adoptNewer(configView('10')), true, 'compared as numbers, not as text');
  assert.equal(client.view()?.config?.draftVersion, '10');
  await assert.rejects(client.save(setup));
  assert.equal(client.hasUnsettledSave(), true);
  assert.equal(client.adoptNewer(configView('11')), false, 'an unsettled save is never replaced');
});

test('#1369: the first version of a product nobody saved can replace the empty start', async () => {
  const f = fixture();
  const server = scriptedSession({});
  const nothing = { ...configView('1'), config: null };
  const client = createSelectedProductClient({
    productId: product.id,
    storage: f.storage,
    newKey: () => key,
    wait: async () => undefined,
    request: async (path, init) => (init || path.endsWith('preferences') ? server.request(path, init) : nothing),
  });
  assert.equal(client.adoptNewer(configView('1')), false, 'nothing was read yet');
  await client.load();
  assert.equal(client.adoptNewer(nothing), false);
  assert.equal(client.adoptNewer(configView('1')), true);
  assert.equal(client.view()?.config?.draftVersion, '1');
});
