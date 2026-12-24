import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PurchaseView } from '@insignia/contracts';
import { artworkDownloadPath } from '../../src/shared/artwork-file-name.ts';

const [original, second, current] = ['1a2b3c4d', '2a2b3c4d', '3a2b3c4d'].map(
  (start) => `${start}-2075-4101-b3bc-429ad31a4059`,
) as [string, string, string];

test('only the artwork to produce now is downloaded under the name it has in the ZIP', () => {
  const placement = {
    id: 'chest',
    originalArtwork: { kind: 'revision', revisionId: original },
    currentAssetId: current,
  };
  const group = {
    index: 0,
    productId: '1',
    placements: [placement],
    presentation: { labels: { placements: { chest: 'Left chest' } } },
  };
  const purchase = {
    purchaseId: 'p',
    orderName: '#1001',
    orderId: 'gid://shopify/Order/1',
    lines: [{ productId: '1', title: 'T-shirt' }],
    groups: [group],
  } as unknown as PurchaseView;
  const query = (assetId: string, version?: number) =>
    new URL(
      artworkDownloadPath(purchase, assetId, purchase.groups[0], purchase.groups[0]?.placements[0], version),
      'https://app.example.test',
    ).searchParams;
  const name = (assetId: string, version?: number) => query(assetId, version).get('name');
  assert.equal(name(current), '1001-01-T-shirt-P1-Left chest');
  assert.equal(name(current, 2), '1001-01-T-shirt-P1-Left chest', 'the newest attached version');
  assert.equal(name(second, 1), '1001-01-T-shirt-P1-Left chest-v1');
  assert.equal(name(original), '1001-01-T-shirt-P1-Left chest-1a2b3c4d');
  // Only the file to produce names its place; the server refuses it once the shopper changed that place.
  const use = (assetId: string, version?: number) =>
    ['place', 'history'].map((key) => query(assetId, version).get(key));
  assert.deepEqual(use(current), ['0:chest', null]);
  assert.deepEqual(use(current, 2), [null, '1']);
  assert.deepEqual(use(original), [null, '1']);
  assert.ok(artworkDownloadPath(purchase, original, undefined, undefined).endsWith('/download?history=1'));
});

test('one artwork on two sides is one file that names both, also when their names are long', () => {
  const placement = (id: string, assetId: string) => ({
    id,
    originalArtwork: { kind: 'revision', revisionId: assetId },
    currentAssetId: assetId,
  });
  const named = (labels: Record<string, string>) => {
    const placements = [placement('back', current), placement('front', current), placement('sleeve', second)];
    const purchase = {
      purchaseId: 'p',
      orderName: '#1001',
      orderId: 'gid://shopify/Order/1',
      lines: [{ productId: '1', title: 'T-shirt' }],
      groups: [{ index: 0, productId: '1', placements, presentation: { labels: { placements: labels } } }],
    } as unknown as PurchaseView;
    return purchase.groups[0]?.placements.map((item) =>
      new URL(
        artworkDownloadPath(purchase, item.currentAssetId ?? '', purchase.groups[0], item),
        'https://app.example.test',
      ).searchParams.get('name'),
    );
  };
  assert.deepEqual(named({ back: 'Rug', front: 'Borst links', sleeve: 'Mouw' }), [
    '1001-01-T-shirt-P1-Rug + P2-Borst links',
    '1001-01-T-shirt-P1-Rug + P2-Borst links',
    '1001-01-T-shirt-P3-Mouw',
  ]);
  assert.equal(named({ back: 'a'.repeat(60), front: 'b'.repeat(60), sleeve: 'c' })?.[0], '1001-01-T-shirt-P1+P2');
});
