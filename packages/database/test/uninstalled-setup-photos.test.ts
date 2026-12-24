import { randomUUID } from 'node:crypto';
import type { MerchantPreviewScope } from '@insignia/application';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDurableCore } from '../src/index.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';
import { releaseEndedFiles } from './support/release-files.js';
import { uninstallWindowFixture, type WindowShop } from './support/uninstall-window-fixture.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('uploaded photos of a kept product setup', () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const core = createDurableCore(pool);
  const store = core.merchantPreviews;
  const productId = '42';
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let lifecycle: ReturnType<typeof uninstallWindowFixture>;
  beforeAll(async () => {
    db = await openTestDatabase();
    lifecycle = uninstallWindowFixture(db);
  });
  afterAll(async () => {
    await pool.end();
    await db?.destroy();
  });

  const scope = (shop: WindowShop, generation: number): MerchantPreviewScope => ({
    shopId: shop.shopId,
    installationGeneration: String(generation),
    kind: 'merchant',
  });
  async function upload(shop: WindowShop, generation: number, collectedAt = new Date()) {
    const assetId = randomUUID();
    const claimId = randomUUID();
    const path = `merchant-previews/${shop.shopId}/${generation}/${assetId}`;
    await store.prepare(scope(shop, generation), {
      assetId,
      shopId: shop.shopId,
      installationGeneration: String(generation),
      productId,
      imageRevisionId: `upload_${assetId}`,
      originalKey: `originals/${path}`,
      previewKey: `previews/${path}.png`,
      manifest: {
        version: 'm6-inspection-v1',
        mimeType: 'image/png',
        byteLength: 10,
        sha256: 'a'.repeat(64),
        width: 100,
        height: 120,
        previewSha256: 'b'.repeat(64),
        previewByteLength: 9,
      },
      collectedAt,
      abandonAt: new Date(+collectedAt + 7 * 86400000),
      state: 'PREPARING',
      claimId: null,
    });
    await store.beginCapture(scope(shop, generation), assetId, claimId, collectedAt);
    await store.finishCapture(scope(shop, generation), assetId, claimId, collectedAt);
    return assetId;
  }
  const image = (assetId: string) => ({
    id: `upload_${assetId}`,
    url: `https://app.example/api/admin/products/${productId}/media/upload_${assetId}`,
    width: 100,
    height: 120,
    alt: '',
  });
  const draft = (assetIds: string[], title = 'Shirt') =>
    JSON.stringify({ selectedSetup: { product: { title, images: assetIds.map(image) } } });
  const save = (shop: WindowShop, assetIds: string[], title?: string) =>
    pool.query('UPDATE product_configs SET draft_value=$2::jsonb WHERE shop_id=$1 AND external_product_id=$3', [
      shop.shopId,
      draft(assetIds, title),
      productId,
    ]);
  const state = async (assetId: string) =>
    (await pool.query<{ state: string }>('SELECT state FROM merchant_preview_assets WHERE asset_id=$1', [assetId]))
      .rows[0]?.state;
  const readable = async (shop: WindowShop, generation: number, assetId: string) =>
    (await store.getUploads(scope(shop, generation), productId, [assetId])).length === 1;
  /** A draft, never published, with one uploaded photo; a second upload was never saved. */
  async function addSetup(shop: WindowShop) {
    await pool.query(
      "INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value) VALUES($1,$2,$3,'m3-config-draft-v1','{}')",
      [shop.shopId, randomUUID(), productId],
    );
    const photo = await upload(shop, 1);
    const unused = await upload(shop, 1);
    await save(shop, [photo]);
    return { shop, photo, unused };
  }
  const shopWithSetup = async () => addSetup(await lifecycle.createShop());
  async function clean() {
    await core.purchases.cleanupDue(1000);
    await releaseEndedFiles(core.purchases);
  }

  it('are read together for a setup with a photo for each of 250 variants', async () => {
    const { shop, photo } = await shopWithSetup();
    const ids = [photo, ...Array.from({ length: 249 }, () => randomUUID())];
    expect((await store.getUploads(scope(shop, 1), productId, ids)).map((row) => row.assetId)).toEqual([photo]);
  });
  it('stay with the setup through uninstalls and are usable after each reinstall, by that shop only', async () => {
    const { shop, photo, unused } = await shopWithSetup();
    const other = await shopWithSetup();
    await lifecycle.privateUninstall(shop, 1);
    await clean();
    expect([await state(photo), await state(unused)]).toEqual(['USABLE', 'RETIRED']);
    // Nobody reads it while the shop is uninstalled, and nothing may delete it.
    expect(await readable(shop, 1, photo)).toBe(false);
    const later = new Date(Date.now() + 30 * 86400000);
    expect(await store.markDeleting(photo, later)).toBeNull();
    await expect(
      pool.query("UPDATE merchant_preview_assets SET state='DELETING' WHERE asset_id=$1", [photo]),
    ).rejects.toMatchObject({ code: '23514' });

    await lifecycle.reinstall(shop, 2);
    expect(await readable(shop, 2, photo)).toBe(true);
    expect(await readable(other.shop, 1, photo)).toBe(false);
    await expect(save(other.shop, [photo])).rejects.toMatchObject({ code: '23514' });
    const added = await upload(shop, 2);
    await save(shop, [photo, added], 'Shirt with a second photo');

    await lifecycle.privateUninstall(shop, 2);
    await clean();
    await lifecycle.reinstall(shop, 3);
    expect([await readable(shop, 3, photo), await readable(shop, 3, added)]).toEqual([true, true]);

    // Taken out of the setup, it is cleaned up like every other unused upload.
    await save(shop, [added]);
    expect((await store.markDeleting(photo, later))?.state).toBe('DELETING');
    await expect(save(shop, [photo, added])).rejects.toMatchObject({ code: '23514' });
  });

  it('stay when only an earlier installation is erased', async () => {
    const { shop, photo } = await shopWithSetup();
    await lifecycle.privateUninstall(shop, 1);
    await clean();
    await lifecycle.redact(shop);
    await lifecycle.reinstall(shop, 2);
    await clean();
    expect(await readable(shop, 2, photo)).toBe(true);
    await lifecycle.drain(shop.shopId, [1]);
    expect(await state(photo)).toBe('USABLE');
    expect(await lifecycle.count('product_configs', shop.shopId)).toBe(1);
  });

  it('go with the setup when the store is erased', async () => {
    let photo = '';
    const window = await lifecycle.window({}, { installed: async (shop) => (photo = (await addSetup(shop)).photo) });
    const { shopId } = window.shop;
    // The first installation is being erased already, the second one not yet.
    await clean();
    expect(await state(photo)).toBe('USABLE');
    await createUninstallPrivacyRepository(db).recoverPending(1000);
    await clean();
    expect(await state(photo)).toBe('RETIRED');
    for (const { asset_id } of (
      await pool.query<{ asset_id: string }>('SELECT asset_id::text FROM merchant_preview_assets WHERE shop_id=$1', [
        shopId,
      ])
    ).rows) {
      await store.markDeleting(asset_id, new Date());
      await store.finishDeleting(asset_id, new Date());
    }
    expect(await lifecycle.drain(shopId)).toEqual(['drained', 'drained']);
    expect(await lifecycle.count('product_configs', shopId)).toBe(0);
  });

  it('go once the shop stayed uninstalled for 30 days, whatever a later installation still finds', async () => {
    const uninstalledFor = (shop: WindowShop, interval: string) =>
      pool.query(
        `UPDATE installation_generations SET activated_at=clock_timestamp()-interval '60 days',
          deactivated_at=clock_timestamp()-$2::interval WHERE shop_id=$1 AND generation=1`,
        [shop.shopId, interval],
      );
    // Uploaded a moment ago, so only the end of the 30 days can make it go.
    const { shop, photo } = await shopWithSetup();
    const back = await shopWithSetup();
    for (const each of [shop, back.shop]) await lifecycle.privateUninstall(each, 1);
    await clean();
    await uninstalledFor(shop, '29 days 23 hours');
    await clean();
    expect(await state(photo)).toBe('USABLE');
    // The end of the 30 days alone makes the files step look again.
    await uninstalledFor(shop, '30 days');
    await clean();
    expect(await state(photo)).toBe('RETIRED');

    // A photo marked for deletion goes, also when the shop comes back before the inspector ran.
    await lifecycle.reinstall(shop, 2);
    expect(await readable(shop, 2, photo)).toBe(false);
    expect((await store.markDeleting(photo, new Date()))?.state).toBe('DELETING');
    // The setup itself stays.
    expect(await lifecycle.count('product_configs', shop.shopId)).toBe(1);

    // Back after 30 days, but before the photo was marked: it is in use again.
    await uninstalledFor(back.shop, '31 days');
    await lifecycle.reinstall(back.shop, 2);
    await clean();
    expect(await readable(back.shop, 2, back.photo)).toBe(true);
  });

  it('go at once when the next installation takes them out of the setup, also after the earlier one was erased', async () => {
    for (const erased of [false, true]) {
      const { shop, photo } = await shopWithSetup();
      await lifecycle.privateUninstall(shop, 1);
      await clean();
      if (erased) await lifecycle.redact(shop);
      await lifecycle.reinstall(shop, 2);
      if (erased) await lifecycle.drain(shop.shopId, [1]);
      else
        await pool.query(
          `UPDATE installation_generations SET activated_at=clock_timestamp()-interval '80 hours',
            deactivated_at=clock_timestamp()-interval '73 hours' WHERE shop_id=$1 AND generation=1`,
          [shop.shopId],
        );
      await clean();
      expect(await readable(shop, 2, photo)).toBe(true);
      // Replaced within the 7 days that an unused upload of the current installation stays.
      const added = await upload(shop, 2);
      await save(shop, [added]);
      await clean();
      expect([await state(photo), await state(added)]).toEqual(['RETIRED', 'USABLE']);
      expect((await store.markDeleting(photo, new Date()))?.state).toBe('DELETING');
    }
  });

  it('a setup whose photo is already gone can still be saved, but cannot take a gone photo back', async () => {
    const { shop, photo } = await shopWithSetup();
    await lifecycle.privateUninstall(shop, 1);
    await pool.query("UPDATE merchant_preview_assets SET state='RETIRED' WHERE asset_id=$1", [photo]);
    await lifecycle.reinstall(shop, 2);
    expect(await readable(shop, 2, photo)).toBe(false);
    await save(shop, [photo], 'A method was renamed');
    await save(shop, []);
    await expect(save(shop, [photo])).rejects.toMatchObject({ code: '23514' });
  });
});
