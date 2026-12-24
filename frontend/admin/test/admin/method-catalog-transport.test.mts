import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMethodCatalogTransport, type MethodJournalStorage } from '../../src/islands/method-catalog-transport.ts';

const id = 'cc756ade-f50a-4f5c-94b7-fd320a7a75e6';
const configuration = {
  id,
  name: 'Print',
  explanation: '',
  pricing: 'fixed' as const,
  amount: '3.50',
  assignment: 'manual' as const,
  productIds: [],
  tags: [],
  tagMatch: 'any' as const,
};
function storage(): MethodJournalStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}
const scope = { shop: 'example.myshopify.com', authority: 'a'.repeat(64), currency: 'USD' as const };
test('Method writes survive a lost reply and reload with the identical command and idempotency identity', async () => {
  const journal = storage();
  const sends: { key: string | null; body: string | undefined }[] = [];
  let lost = true;
  const request = async (_path: string, init?: RequestInit) => {
    sends.push({
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    if (lost) {
      lost = false;
      throw new Error('Lost reply');
    }
    return { kind: 'created', method: { configuration, version: '1', currency: 'USD' } };
  };
  const first = createMethodCatalogTransport({ ...scope, records: [], storage: journal, request });
  await assert.rejects(first.persist([configuration]), /Lost reply/);
  const reloaded = createMethodCatalogTransport({ ...scope, records: [], storage: journal, request });
  await reloaded.resume();
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], sends[0]);
  await reloaded.persist([configuration]);
  assert.equal(sends.length, 2);
});
test('Method command journals cannot be resumed under another authorization generation', async () => {
  const journal = storage();
  let calls = 0;
  await assert.rejects(
    createMethodCatalogTransport({
      ...scope,
      records: [],
      storage: journal,
      request: async () => {
        throw new Error('Lost reply');
      },
    }).persist([configuration]),
  );
  await createMethodCatalogTransport({
    ...scope,
    authority: 'b'.repeat(64),
    records: [],
    storage: journal,
    request: async () => {
      calls++;
      return {};
    },
  }).resume();
  assert.equal(calls, 0);
});

test('API reload keeps stored legacy product identities, and method usage comes from product setups', async () => {
  const { methodConfigurationForPicker } = await import('../../src/islands/method-catalog-transport.ts');
  const { productsUsing } = await import('../../src/methods/method-configuration.mts');
  const record = { ...configuration, productIds: ['111'] };
  const product = { id: 'gid://shopify/Product/111', title: 'Shirt', image: '', tags: [], setup: [] };
  assert.deepEqual(methodConfigurationForPicker(record).productIds, [product.id]);
  assert.deepEqual(productsUsing(record, [product]), []);
  const using = { ...product, setup: [{ methodId: id, locations: 1, pricedLocations: 1 }] };
  assert.deepEqual(productsUsing({ ...record, productIds: [] }, [product, using]), [using]);
});

test("the editor's Add method creates one library method with the Methods page's command and a reusable identity", async () => {
  const { createLibraryMethod } = await import('../../src/islands/method-catalog-transport.ts');
  const sends: { path: string; init: RequestInit }[] = [];
  const created = { ...configuration, name: 'Flock', pricing: 'product' as const, amount: '' };
  let lost = true;
  const request = async (path: string, init?: RequestInit) => {
    assert.ok(init);
    sends.push({ path, init });
    if (lost) {
      lost = false;
      throw new Error('Lost reply');
    }
    return { kind: 'created', method: { configuration: created, version: '1' } };
  };
  const input = {
    id,
    key: 'b7e4ad31-6f0b-4a43-9a4b-8d1f5f3c2e10',
    name: 'Flock',
    authority: scope.authority,
    currency: scope.currency,
    request,
  };
  await assert.rejects(createLibraryMethod(input), /Lost reply/);
  const method = await createLibraryMethod(input);
  assert.deepEqual(method, { configuration: created, version: '1' });
  assert.equal(sends.length, 2);
  for (const { path, init } of sends) {
    const headers = new Headers(init.headers);
    assert.equal(path, '/api/admin/methods');
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('Idempotency-Key'), input.key);
    assert.equal(headers.get('X-Insignia-Method-Authority'), scope.authority);
    assert.equal(headers.get('X-Insignia-Method-Currency'), 'USD');
    assert.deepEqual(JSON.parse(String(init.body)), {
      configuration: {
        id,
        name: 'Flock',
        explanation: '',
        pricing: 'product',
        amount: '',
        assignment: 'manual',
        productIds: [],
        tags: [],
        tagMatch: 'any',
      },
    });
  }
  await assert.rejects(
    createLibraryMethod({
      ...input,
      request: async () => ({
        kind: 'created',
        method: { configuration: { ...created, id: 'cc756ade-f50a-4f5c-94b7-fd320a7a75e7' }, version: '1' },
      }),
    }),
    /identity mismatch/,
  );
});

test('explicitly saving an equal Method price adopts current currency through one versioned write, never during load', async () => {
  const calls: RequestInit[] = [];
  const transport = createMethodCatalogTransport({
    ...scope,
    currency: 'EUR',
    records: [{ configuration, version: '1', currency: 'USD' }],
    storage: storage(),
    request: async (_path, init) => {
      assert.ok(init);
      calls.push(init);
      assert.equal(init.method, 'PUT');
      assert.equal(new Headers(init.headers).get('X-Insignia-Method-Currency'), 'EUR');
      assert.deepEqual(JSON.parse(String(init.body)), { configuration, version: '1' });
      return { kind: 'saved', method: { configuration, version: '2', currency: 'EUR' } };
    },
  });
  assert.equal(transport.currentRecords()[0]?.currency, 'USD');
  await transport.persist([configuration]);
  assert.equal(calls.length, 1, 'A reviewed same nominal amount still needs a currency metadata write');
  assert.equal(transport.currentRecords()[0]?.currency, 'EUR');
  await transport.persist([configuration]);
  assert.equal(calls.length, 1);
});
test('#451: a Shopify BUSY 409 keeps the Method journal so the identical command is retried', async () => {
  const journal = storage();
  const sends: (string | null)[] = [];
  let busy = true;
  const request = async (_path: string, init?: RequestInit) => {
    sends.push(new Headers(init?.headers).get('Idempotency-Key'));
    if (busy) {
      busy = false;
      throw Object.assign(new Error('Shopify is busy right now. Wait a few seconds and try again.'), {
        status: 409,
        code: 'BUSY',
      });
    }
    return { kind: 'created', method: { configuration, version: '1', currency: 'USD' } };
  };
  const first = createMethodCatalogTransport({ ...scope, records: [], storage: journal, request });
  await assert.rejects(first.persist([configuration]), /Shopify is busy/);
  const reloaded = createMethodCatalogTransport({ ...scope, records: [], storage: journal, request });
  await reloaded.resume();
  assert.equal(sends.length, 2);
  assert.equal(sends[1], sends[0]);
});

test('#1283: a Method write without a clear answer is sent once more, and stays for Retry when that fails too', async () => {
  for (const failure of [{ dispatched: true }, { status: 500 }, { status: 503 }])
    for (const lost of [1, 2]) {
      const sends: (string | null)[] = [];
      const waits: number[] = [];
      const journal = storage();
      const transport = createMethodCatalogTransport({
        ...scope,
        records: [],
        storage: journal,
        wait: async (ms) => {
          waits.push(ms);
        },
        request: async (_path, init) => {
          sends.push(`${new Headers(init?.headers).get('Idempotency-Key')} ${init?.body}`);
          if (sends.length <= lost) throw Object.assign(new Error('Lost'), failure);
          return { kind: 'created', method: { configuration, version: '1', currency: 'USD' } };
        },
      });
      const saving = transport.persist([configuration]);
      if (lost === 1) await saving;
      else await assert.rejects(saving, /Lost/);
      assert.equal(sends.length, 2);
      assert.equal(sends[1], sends[0]);
      assert.deepEqual(waits, [2000]);
      if (lost === 2) await transport.persist([configuration]);
      assert.equal(new Set(sends).size, 1);
    }
});

test('#1331: a save that got no answer once counts as unanswered, whatever the server said to the other try', async () => {
  const lost = Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
  const refused = Object.assign(new Error('Unavailable'), { status: 503 });
  for (const [tries, reported] of [
    [[lost, refused], lost],
    [[refused, lost], lost],
    [[refused, refused], refused],
  ] as const) {
    const answers = [...tries];
    const transport = createMethodCatalogTransport({
      ...scope,
      records: [],
      storage: storage(),
      wait: async () => undefined,
      request: async () => {
        throw answers.shift();
      },
    });
    await assert.rejects(transport.persist([configuration]), (error) => error === reported);
    assert.equal(transport.hasUnfinished(), true);
  }
});

/** #1290: a server that does each request once per key, checks versions and never creates a deleted ID again. `lose`
 * answers the next writes with nothing: each never arrived, or only its answer was lost. */
function methodServer(...names: string[]) {
  type Row = { configuration: typeof configuration; version: string; currency: string };
  const ids = names.map((_, index) => `cc756ade-f50a-4f5c-94b7-fd320a7a75a${index}`);
  let rows: Row[] = names.map((name, index) => ({
    configuration: { ...configuration, id: ids[index]!, name },
    version: '1',
    currency: 'USD',
  }));
  const used = new Set(ids);
  const receipts = new Map<string, { method?: Row; kind: string }>();
  const outages: (boolean | null)[] = [];
  let sends = 0;
  function answer(method: string, id: string, body: { configuration: typeof configuration; version?: string }) {
    const row = rows.find((value) => value.configuration.id === id);
    if (method === 'POST' ? used.has(id) : row?.version !== body.version) return { kind: 'conflict' };
    if (method === 'DELETE') {
      rows = rows.filter((value) => value !== row);
      return { kind: 'deleted' };
    }
    used.add(id);
    const next = { configuration: body.configuration, version: String(Number(row?.version ?? 0) + 1), currency: 'USD' };
    rows = row ? rows.map((value) => (value === row ? next : value)) : [...rows, next];
    return { kind: row ? 'saved' : 'created', method: next };
  }
  const request = async (path: string, init?: RequestInit) => {
    sends++;
    const lost = () => Object.assign(new TypeError('Failed to fetch'), { dispatched: true });
    const outage = outages.length ? outages.shift() : null;
    if (outage === false) throw lost();
    const key = new Headers(init?.headers).get('Idempotency-Key')!;
    const body = JSON.parse(String(init?.body));
    const id = init?.method === 'POST' ? body.configuration.id : path.split('/').at(-1);
    if (!receipts.has(key)) receipts.set(key, answer(init!.method!, id, body));
    if (outage) throw lost();
    const receipt = receipts.get(key)!;
    const stored = receipt.method;
    if (
      receipt.kind === 'conflict' ||
      (stored && !rows.some((row) => row.configuration.id === id && row.version === stored.version))
    )
      throw Object.assign(new Error('This method changed or was removed.'), { status: 409 });
    return receipt;
  };
  const journal = storage();
  return {
    journal,
    sends: () => sends,
    /** Answers `before` writes, then gives none to the next one and its automatic repeat. */
    lose: (arrives: boolean, before = 0) => {
      outages.push(...Array<null>(before).fill(null), arrives, arrives);
    },
    online: () => {
      outages.length = 0;
    },
    shown: () => rows.map((row) => row.configuration),
    names: () => rows.map((row) => row.configuration.name),
    colleague: (name: string) => {
      rows = rows.map((row, index) =>
        index ? row : { ...row, configuration: { ...row.configuration, name }, version: `${Number(row.version) + 1}` },
      );
    },
    page: (now: () => number = () => 0) =>
      createMethodCatalogTransport({
        ...scope,
        records: structuredClone(rows),
        storage: journal,
        request,
        now,
        wait: async () => undefined,
      }),
  };
}
const rename = (methods: (typeof configuration)[], index: number, name: string) =>
  methods.map((method, position) => (position === index ? { ...method, name } : method));
const resultOf = (page: ReturnType<typeof createMethodCatalogTransport>) =>
  page.currentRecords().map((record) => record.configuration.name);

for (const arrives of [true, false]) {
  const lost = arrives ? 'whose answer was lost' : 'that never arrived';
  test(`#1290: after a save ${lost}, the next save ends at the newer edits`, async () => {
    const server = methodServer('Print');
    const shown = server.shown();
    const page = server.page();
    server.lose(arrives);
    await assert.rejects(page.persist(rename(shown, 0, 'A')), /Failed to fetch/);
    assert.equal(page.hasUnfinished(), true);
    server.lose(arrives);
    await assert.rejects(page.persist(rename(shown, 0, 'B')), /Failed to fetch/, 'still offline');
    await page.persist(rename(shown, 0, 'B'));
    assert.deepEqual(server.names(), ['B']);
    assert.deepEqual(resultOf(page), ['B']);
    assert.equal(page.hasUnfinished(), false);
  });

  test(`#1290: after a save ${lost}, saving the earlier list again restores it`, async () => {
    const server = methodServer('Print', 'Flock');
    const shown = server.shown();
    const page = server.page();
    server.lose(arrives);
    await assert.rejects(page.persist(rename(shown, 0, 'A')));
    server.lose(arrives, 1); // The restoring save gets no answer either.
    await assert.rejects(page.persist(shown));
    assert.equal(page.hasUnfinished(), true);
    await page.persist(shown);
    assert.deepEqual(server.names(), ['Print', 'Flock']);
  });

  test(`#1290: a create ${lost} and a new name make one method; discarding it makes none`, async () => {
    for (const name of ['B', null]) {
      const server = methodServer();
      const page = server.page();
      server.lose(arrives);
      await assert.rejects(page.persist([configuration]));
      await page.persist(name ? [{ ...configuration, name }] : []);
      assert.deepEqual(server.names(), name ? [name] : []);
    }
  });

  test(`#1290: any one of several changes ${lost} leaves no duplicate and what is on the screen`, async () => {
    for (const before of [0, 1, 2]) {
      const server = methodServer('Print', 'Flock');
      const shown = server.shown();
      const page = server.page();
      const change = [
        { ...shown[0]!, name: 'A' },
        { ...configuration, name: 'New' },
      ]; // One edited, deleted and new.
      server.lose(arrives, before);
      await assert.rejects(page.persist(change), /Failed to fetch/, `${before}`);
      assert.equal(page.hasUnfinished(), true);
      await page.persist(rename(change, 0, 'B'));
      assert.deepEqual(server.names(), ['B', 'New']);
      assert.deepEqual(resultOf(page), ['B', 'New']);
    }
  });

  test(`#1290: a delete ${lost} stands, also when that method is still on the screen`, async () => {
    const server = methodServer('Print', 'Flock');
    const shown = server.shown();
    const page = server.page();
    server.lose(arrives);
    await assert.rejects(page.persist(shown.slice(1)));
    await page.persist(rename(shown, 1, 'B'));
    assert.deepEqual(server.names(), ['B']);
    assert.deepEqual(resultOf(page), ['B']);
    await page.persist(rename(shown, 0, 'Changed'));
    assert.deepEqual(resultOf(page), ['Flock'], 'never created again');
  });

  test(`#1290: after a save ${lost}, a colleague's newer version is never overwritten`, async () => {
    const server = methodServer('Print');
    const shown = server.shown();
    const page = server.page();
    server.lose(arrives);
    await assert.rejects(page.persist(rename(shown, 0, 'A')));
    server.colleague('Colleague');
    for (const name of ['B', 'B']) await assert.rejects(page.persist(rename(shown, 0, name)), { status: 409 });
    assert.deepEqual(server.names(), ['Colleague']);
  });

  test(`#1290: a save ${lost} more than 30 minutes ago blocks neither an open page nor a new one`, async () => {
    let now = 0;
    const server = methodServer('Print');
    const shown = server.shown();
    const page = server.page(() => now);
    server.lose(arrives);
    await assert.rejects(page.persist(rename(shown, 0, 'A')));
    now = 31 * 60 * 1000;
    const kept = server.journal.getItem(`insignia:method-write:v1:${scope.shop}:${scope.authority}`)!;
    await page.persist(rename(shown, 0, 'B'));
    assert.deepEqual(server.names(), ['B']);
    server.journal.setItem(`insignia:method-write:v1:${scope.shop}:${scope.authority}`, kept);
    const reloaded = server.page(() => now);
    const sends = server.sends();
    await reloaded.resume();
    assert.equal(server.sends(), sends, 'dropped, not sent');
    await reloaded.persist(rename(shown, 0, 'C'));
    assert.deepEqual(server.names(), ['C']);
  });

  test(`#1290: a save ${lost} that a reload can't finish either is finished by the next save, not undone`, async () => {
    for (const lostAgain of [false, true]) {
      const server = methodServer('Print', 'Flock');
      server.lose(arrives);
      await assert.rejects(server.page().persist([...rename(server.shown(), 0, 'A'), configuration]));
      server.lose(false);
      const page = server.page();
      const shown = server.shown();
      await assert.rejects(page.resume());
      assert.equal(page.hasUnfinished(), false, 'nothing on this page is unsaved');
      if (lostAgain) {
        server.lose(arrives, 2); // The new save, or the last part of the earlier one.
        await assert.rejects(page.persist(rename(shown, 1, 'B')));
      }
      await page.persist(rename(shown, 1, 'B'));
      assert.deepEqual(server.names(), ['A', 'B', configuration.name]);
    }
  });

  test(`#1290: after a reload with a save ${lost}, going back to the text shown there undoes a newer save too`, async () => {
    for (const newerArrives of [false, true]) {
      const server = methodServer('Print');
      server.lose(arrives);
      await assert.rejects(server.page().persist(rename(server.shown(), 0, 'A')));
      server.lose(false);
      const page = server.page();
      const shown = server.shown();
      await assert.rejects(page.resume());
      server.lose(newerArrives, 1); // A is finished; the answer to B is lost.
      await assert.rejects(page.persist(rename(shown, 0, 'B')));
      await page.persist(shown);
      assert.deepEqual(server.names(), [shown[0]!.name]);
    }
  });
}

test('#1290: an unreadable unfinished save is dropped', async () => {
  const server = methodServer('Print');
  server.journal.setItem(`insignia:method-write:v1:${scope.shop}:${scope.authority}`, '{"operations":');
  const page = server.page();
  await page.resume();
  await page.persist(rename(server.shown(), 0, 'B'));
  assert.deepEqual(server.names(), ['B']);
});
