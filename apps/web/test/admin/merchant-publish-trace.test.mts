import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MerchantDraftSchema, type SelectedProductSetup, SelectedProductSetupSchema } from '@insignia/contracts';
import { createDurableCore, sha256CanonicalJson } from '@insignia/database';
import { Pool } from 'pg';
import { createMethodLibrary } from '../../src/server/admin/methods.ts';
import { PUBLICATION_STEP_MARGIN_MS } from '../../src/server/merchant-config.ts';
import { selectedProductDraft } from '../../src/server/selected-product.ts';
import { required } from './support/fixtures.mts';
import { traceStatements } from './support/statement-trace.mts';

process.env.PUBLICATION_LATENCY_MS = '1';
const { firstPublication } = await import('./support/publication-latency.mts');
type Preparation = Awaited<
  ReturnType<NonNullable<NonNullable<Parameters<typeof firstPublication>[1]>['preparePublication']>>
>;

/**
 * What one Publish request does, step by step: its answer, every SQL statement, provider call and preparation in
 * order, then its timing spans, each under its parent. A change here is a change in cost or behaviour.
 */
const database = process.env.DATABASE_URL;

type Timing = Awaited<ReturnType<typeof firstPublication>>['timings'][number];
const spans = (timing: Timing | undefined, parent: number | null = null): string =>
  (timing?.spans ?? [])
    .filter((span) => span.parentId === parent)
    .map((span) => {
      const inner = spans(timing, span.id);
      return inner ? `${span.stage}(${inner})` : span.stage;
    })
    .join(' ');

async function publication() {
  const trace: string[] = [];
  const pool = new Pool({ connectionString: database });
  traceStatements(pool, trace);
  const core = createDurableCore(pool);
  let prepare = async (): Promise<Preparation> => ({ ready: true, reason: null });
  const f = await firstPublication(core, {
    labels: true,
    preparePublication: async () => {
      trace.push('preparation');
      return prepare();
    },
  });
  f.beforeCall((label) => trace.push(`provider ${label}`));
  const editor = new Pool({ connectionString: database });
  return {
    ...f,
    core,
    trace,
    editor,
    prepareWith: (next: () => Promise<Preparation>) => {
      prepare = next;
    },
    /** Changes the stored draft without its version, as no merchant request can. */
    draft: (change: string) =>
      editor.query(`UPDATE product_configs SET draft_value = ${change} WHERE config_id = $1`, [f.configId]),
    bumpDraft: () =>
      editor.query('UPDATE product_configs SET draft_version = draft_version + 1 WHERE config_id = $1', [f.configId]),
    /** One publish by a direct call: its answer or failure (ids left out), then what it did. */
    async call(publish: () => Promise<unknown>) {
      trace.length = 0;
      const answer = JSON.stringify(await publish().catch((error: Error) => ({ failed: error.message })));
      return [answer.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>'), ...trace.slice()];
    },
    /** One publish request: its status and answer, what it did, and its timing spans. */
    async step(key: string) {
      let status = 0;
      const [answer, ...done] = await this.call(async () => {
        const response = await f.publish(`publish-${key}`);
        status = response.status;
        return response.json();
      });
      return [`${status} ${answer}`, ...done, `spans ${spans(f.timings.at(-1))}`];
    },
    /** The running request's session gets too short for another step. */
    endSession: () => {
      f.actor().expiresAtMs = Date.now() + PUBLICATION_STEP_MARGIN_MS - 1_000;
    },
    renewSession: () => f.session({ expiresAtMs: Date.now() + 60_000 }),
    async close() {
      await editor.end();
      await core.close();
    },
  };
}

test('a Publish request runs its gates, command and steps in this order', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const done: Record<string, string[]> = {};
  const f = await publication();
  try {
    f.endSession();
    done['session too short'] = await f.step('short');
    f.renewSession();
    f.prepareWith(async () => ({ ready: false, reason: 'Not now' }));
    done['preparation refused'] = await f.step('refused');
    f.prepareWith(async () => ({ ready: false, reason: 'New session', resend: true }));
    done['preparation needs a new session'] = await f.step('resend');
    f.prepareWith(async () => {
      f.endSession();
      return { ready: true, reason: null };
    });
    done['session ends before the command'] = await f.step('ends');
    f.renewSession();
    f.prepareWith(async () => {
      await f.bumpDraft();
      return { ready: true, reason: null };
    });
    done['draft changed during preparation'] = await f.step('changed');
    done['the same changed draft again'] = await f.step('changed');
    done['draft changed before the request'] = await f.step('stale');
  } finally {
    await f.close();
  }
  t.assert.snapshot(done);
});

test('a Publish request refuses these drafts before any preparation', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const done: Record<string, string[]> = {};
  const f = await publication();
  try {
    const refuse = async (name: string, path: string, value: unknown) => {
      const { draftValue } = (await f.core.configs.getConfig(f.shopId, f.configId)) as { draftValue: unknown };
      await f.draft(`jsonb_set(draft_value::jsonb, '${path}', '${JSON.stringify(value)}')`);
      done[name] = await f.step(name.replaceAll(' ', '-'));
      await f.draft(`'${JSON.stringify(draftValue)}'`);
    };
    await refuse('optional mode', '{mode}', 'optional');
    await refuse('no placements', '{placements}', []);
    await refuse('another currency', '{shopCurrency}', 'EUR');
    f.setDenials(1);
    done['plan refused'] = await f.step('denied');
  } finally {
    await f.close();
  }
  t.assert.snapshot(done);
});

test('a first publication, its replays and the next one take these steps', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const done: Record<string, string[]> = {};
  const f = await publication();
  try {
    f.afterWrite(f.endSession);
    done['session ends after the first write'] = await f.step('first');
    f.renewSession();
    f.afterWrite(() => {});
    f.setDenials(1);
    done['plan refused on resume'] = await f.step('first');
    done['another request meanwhile'] = await f.step('second');
    done['resumed to active'] = await f.step('first');
    done['replayed once active'] = await f.step('first');
    done['published again'] = await f.step('second');
    await f.bumpDraft();
    done['replayed after the draft changed'] = await f.step('second');
  } finally {
    await f.close();
  }
  t.assert.snapshot(done);
});

test('an uninterrupted first publication takes these steps, without a measured size too', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const f = await publication();
  try {
    await f.draft("draft_value::jsonb #- '{geometry,steps,0,physicalMm}'");
    t.assert.snapshot(await f.step('whole'));
    const { rows } = await f.editor.query(
      "SELECT geometry_value->'steps' AS steps FROM config_revision_geometry WHERE config_id = $1",
      [f.configId],
    );
    assert.deepEqual(rows, [{ steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }] }]);
  } finally {
    await f.close();
  }
});

const image = { id: 'product_42', url: 'https://cdn.shopify.com/front.jpg', width: 800, height: 900, alt: '' };
/** What the editor saves for a product with one measured view. */
const shirt = (id: string) => ({
  id,
  title: 'Synthetic admin shirt',
  images: [image],
  methods: [{ id: 'print', name: 'Print', explanation: 'Ink', pricing: 'fixed', amount: '3.50', translations: {} }],
  views: [
    {
      id: 'front',
      name: 'Front',
      imageUrl: image.url,
      imageWidth: image.width,
      imageHeight: image.height,
      calibration: {
        imageUrl: image.url,
        imageWidth: image.width,
        imageHeight: image.height,
        a: { x: 0, y: 0 },
        b: { x: 0.5, y: 0 },
        distanceCm: 20,
      },
      placements: [
        {
          id: 'chest',
          name: 'Chest',
          rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
          widthCm: '10',
          heightCm: '12',
          methodIds: ['print'],
          logoLaterAllowed: true,
          sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: { print: '3.50' } }],
        },
      ],
    },
  ],
});

const inShopify = (id: string) => ({
  id,
  title: 'Synthetic admin shirt',
  status: 'ACTIVE',
  imageUrl: image.url,
  variants: [],
  images: [image],
});

test('sizes last only as long as the measurement they came from', { skip: !database, timeout: 60_000 }, async () => {
  const f = await publication();
  try {
    const staff = f.actor();
    const authority = sha256CanonicalJson(
      required(await f.core.tenants.getActiveAuthorizationScope({ shopId: f.shopId, installationGeneration: '1' })),
    );
    let draftVersion = '1';
    /** One save as the editor sends it: the stored draft with the new setup in it. Answers the sizes now stored. */
    const save = async (change: (view: SelectedProductSetup['product']['views'][number]) => void) => {
      const { draftValue } = required(await f.core.configs.getConfig(f.shopId, f.configId));
      const selectedSetup = SelectedProductSetupSchema.parse({
        version: 'selected-product-setup-v1',
        methodBindings: {},
        product: shirt(f.productGid),
      });
      change(required(selectedSetup.product.views[0]));
      selectedSetup.product.images = selectedSetup.product.images.map((entry) => ({
        ...entry,
        url: required(selectedSetup.product.views[0]).imageUrl,
      }));
      const saved = await f.configs.save(staff, f.productGid, {
        configId: f.configId,
        draftVersion,
        draft: { ...MerchantDraftSchema.parse(draftValue), selectedSetup },
        idempotencyKey: `save-${draftVersion}`,
        authority,
      });
      assert.equal(saved.kind, 'saved');
      draftVersion = saved.draftVersion;
      const { rows } = await f.editor.query(
        "SELECT draft_value->'geometry'->'steps'->0->'physicalMm' AS size FROM product_configs WHERE config_id = $1",
        [f.configId],
      );
      return rows[0].size;
    };
    const measured = { width: 40, height: 45 };
    assert.deepEqual(await save(() => {}), measured);
    // Shopify gave the same photo, with its pixel size, another address.
    const moved = await save((view) => {
      view.imageUrl = 'https://cdn.shopify.com/front-2.jpg';
    });
    assert.equal(moved, null);
    assert.deepEqual(await save(() => {}), measured);
    // Clearing the measurement, or choosing the same photo again.
    const clear = (view: { calibration?: unknown }) => {
      delete view.calibration;
    };
    assert.equal(await save(clear), null);
    assert.equal(await save(clear), null);
    const published = await f.configs.publish(staff, f.productGid, {
      configId: f.configId,
      draftVersion,
      idempotencyKey: 'publish-cleared',
      authority,
      product: inShopify(f.productGid),
    });
    assert.equal(published.kind, 'accepted');
    const { rows } = await f.editor.query(
      "SELECT geometry_value->'steps' AS steps FROM config_revision_geometry WHERE config_id = $1",
      [f.configId],
    );
    assert.deepEqual(rows, [{ steps: [{ id: 'chest:small', widthFraction: 0.5, heightFraction: 0.5 }] }]);
  } finally {
    await f.close();
  }
});

test('a draft linked to a library method is published only while that method and the setup authority hold', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const done: Record<string, string[]> = {};
  const f = await publication();
  try {
    const staff = f.actor();
    const methods = createMethodLibrary(f.core, { currency: async () => 'USD' });
    const method = {
      id: randomUUID(),
      name: 'Print',
      explanation: 'Ink',
      pricing: 'fixed' as const,
      amount: '3.50',
      assignment: 'manual' as const,
      productIds: [],
      tags: [],
      tagMatch: 'any' as const,
    };
    await required(methods.saveConfiguration)(staff, method, null, 'linked-create');
    const inherited = (value: string) => ({ value, source: 'catalog' });
    const linked = {
      version: 'selected-product-setup-v1',
      methodBindings: {
        print: {
          catalogMethodId: method.id,
          observedVersion: '1',
          name: inherited('Print'),
          explanation: inherited('Ink'),
          translations: {},
          prices: { default: inherited('3.50'), '["chest","small"]': inherited('3.50') },
          review: null,
        },
      },
      product: shirt(f.productGid),
    };
    const { draftValue } = required(await f.core.configs.getConfig(f.shopId, f.configId));
    const draft = selectedProductDraft(
      SelectedProductSetupSchema.parse(linked),
      MerchantDraftSchema.parse({ ...(draftValue as object), labels: undefined }),
    );
    await f.draft(`'${JSON.stringify(draft)}'`);
    const authority = sha256CanonicalJson(
      required(await f.core.tenants.getActiveAuthorizationScope({ shopId: f.shopId, installationGeneration: '1' })),
    );
    const publish = (idempotencyKey: string, held?: string) =>
      f.call(() =>
        f.configs.publish(staff, f.productGid, {
          configId: f.configId,
          draftVersion: '1',
          idempotencyKey,
          ...(held ? { authority: held } : {}),
          product: inShopify(f.productGid),
        }),
      );
    done['without authority'] = await publish('linked-none');
    done['another authority'] = await publish('linked-other', 'b'.repeat(64));
    const changeMethod = (amount: string) =>
      f.editor.query(
        "UPDATE method_catalog SET configuration = jsonb_set(configuration, '{amount}', $1) WHERE shop_id = $2",
        [JSON.stringify(amount), f.shopId],
      );
    await changeMethod('4.00');
    done['method changed'] = await publish('linked-changed', authority);
    await changeMethod('3.50');
    done.published = await publish('linked-first', authority);
    done['replayed'] = await publish('linked-first', authority);
  } finally {
    await f.close();
  }
  t.assert.snapshot(done);
});
