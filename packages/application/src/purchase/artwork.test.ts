import { describe, expect, it, vi } from 'vitest';
import { artworkManifest, artworkRow } from '../../test/artwork-fixtures.js';
import {
  attachPurchaseArtwork,
  purchaseArtworkDownload,
  purchaseArtworkPreview,
  purchaseArtworkStorePreview,
} from './artwork.js';

const purchaseId = '11111111-1111-4111-8111-111111111111';
const assetId = '22222222-2222-4222-8222-222222222222';
const merchant = { shopId: 'shop', installationGeneration: '1', kind: 'merchant' as const, ownerHash: 'a'.repeat(64) };
describe('merchant-only purchased artwork work', () => {
  it('appends a replacement with CAS without editing purchased economics or original collection deadlines', async () => {
    const appendArtwork = vi.fn(async () => ({ artworkVersion: 2 }));
    await attachPurchaseArtwork(
      merchant,
      { purchaseId, expectedVersion: 1, groupIndex: 0, placementId: 'front', assetId },
      { appendArtwork },
    );
    expect(appendArtwork).toHaveBeenCalledWith(merchant, {
      purchaseId,
      expectedVersion: 1,
      groupIndex: 0,
      placementId: 'front',
      assetId,
      ownerHash: merchant.ownerHash,
    });
  });
  it('denies a buyer capability before it reaches atomic artwork mutation', async () => {
    const appendArtwork = vi.fn();
    await expect(
      attachPurchaseArtwork(
        // Deliberately violate the merchant-only compile-time input to exercise runtime capability rejection.
        { ...merchant, kind: 'guest' } as never,
        { purchaseId, expectedVersion: 1, groupIndex: 0, placementId: 'front', assetId },
        { appendArtwork },
      ),
    ).rejects.toThrow('MERCHANT_REQUIRED');
    expect(appendArtwork).not.toHaveBeenCalled();
  });
  it('downloads only an exact purchase-owned usable original with a lifetime capped by its original expiry', async () => {
    const clock = () => new Date('2026-10-20T10:00:00.000Z');
    const expiresAt = new Date('2026-10-20T10:02:00.000Z');
    const asset = artworkRow({
      assetId,
      shopId: 'shop',
      installationGeneration: '1',
      state: 'USABLE',
      expiresAt,
      originalKey: 'private/original',
      manifest: { ...artworkManifest, mimeType: 'image/svg+xml', sha256: 'b'.repeat(64), byteLength: 123 },
    });
    const getAuthorizedArtwork = vi.fn(async () => asset);
    const presignRead = vi.fn(async () => 'https://private.example/signed');
    const takeArtwork = vi.fn(async () => {});
    const result = await purchaseArtworkDownload(
      merchant,
      { purchaseId, assetId },
      { getAuthorizedArtwork, takeArtwork, storage: { presignRead }, clock },
    );
    expect(takeArtwork).toHaveBeenCalledWith(merchant, { purchaseId, assetId, take: true });
    expect(takeArtwork.mock.invocationCallOrder[0]).toBeLessThan(presignRead.mock.invocationCallOrder[0] ?? 0);
    expect(getAuthorizedArtwork).toHaveBeenCalledWith(merchant, { purchaseId, assetId });
    expect(presignRead).toHaveBeenCalledWith({
      key: 'private/original',
      expiresAt,
      downloadFilename: `artwork-${assetId}.svg`,
    });
    // The orders page names the file; anything that is no plain file name keeps the general one.
    for (const [name, filename] of [
      ['1001-01-T-shirt-P1-Hinten 前', '1001-01-T-shirt-P1-Hinten 前.svg'],
      ['../secret', `artwork-${assetId}.svg`],
      ['a"b', `artwork-${assetId}.svg`],
      ['a\r\nb', `artwork-${assetId}.svg`],
      ['x'.repeat(400), `artwork-${assetId}.svg`],
    ]) {
      await purchaseArtworkDownload(
        merchant,
        { purchaseId, assetId, name },
        { getAuthorizedArtwork, takeArtwork, storage: { presignRead }, clock },
      );
      expect(presignRead).toHaveBeenLastCalledWith(expect.objectContaining({ downloadFilename: filename }));
    }
    expect(result).toEqual({
      url: 'https://private.example/signed',
      expiresAt: expiresAt.toISOString(),
      sha256: 'b'.repeat(64),
      byteLength: 123,
      contentType: 'image/svg+xml',
    });
  });
  it('does not expose arbitrary same-tenant artwork', async () => {
    const presignRead = vi.fn();
    await expect(
      purchaseArtworkDownload(
        merchant,
        { purchaseId, assetId },
        { getAuthorizedArtwork: async () => null, takeArtwork: async () => {}, storage: { presignRead } },
      ),
    ).rejects.toThrow('ARTWORK_UNAVAILABLE');
    expect(presignRead).not.toHaveBeenCalled();
  });
  it('gives no link to a file that the shopper changed, for a download or a production sheet', async () => {
    const presignRead = vi.fn();
    const takeArtwork = vi.fn(async (..._input: unknown[]) => {
      throw new Error('CONFLICT');
    });
    const ports = {
      getAuthorizedArtwork: async () =>
        artworkRow({ assetId, shopId: 'shop', state: 'USABLE', manifest: artworkManifest }),
      takeArtwork,
      storage: { presignRead },
      clock: () => new Date(0),
    };
    const place = { groupIndex: 1, placementId: 'back' };
    const file = { purchaseId, assetId };
    const preview = (input: Partial<Parameters<typeof purchaseArtworkStorePreview>[1]>) =>
      purchaseArtworkStorePreview(merchant, { ...file, sheet: false, ...input }, ports);
    await expect(purchaseArtworkDownload(merchant, { ...file, place }, ports)).rejects.toThrow('CONFLICT');
    await expect(preview({ place, sheet: true })).rejects.toThrow('CONFLICT');
    // A look takes nothing, unless the page is from before places were sent: it may be making a sheet.
    await expect(preview({ place })).rejects.toThrow('CONFLICT');
    await expect(preview({ history: true })).rejects.toThrow('CONFLICT');
    await expect(preview({})).rejects.toThrow('CONFLICT');
    expect(takeArtwork.mock.calls).toEqual([
      [merchant, { ...file, place, take: true }],
      [merchant, { ...file, place, take: true }],
      [merchant, { ...file, place, take: false }],
      [merchant, { ...file, history: true, take: false }],
      [merchant, { ...file, take: true }],
    ]);
    expect(presignRead).not.toHaveBeenCalled();
  });
  it('previews only the purchase-owned safe PNG derivative and never the original SVG', async () => {
    const asset = artworkRow({
      assetId,
      shopId: 'shop',
      state: 'USABLE',
      expiresAt: new Date('2026-10-20T10:02:00.000Z'),
      originalKey: 'private/original.svg',
      previewKey: 'private/preview.png',
      manifest: {
        ...artworkManifest,
        mimeType: 'image/svg+xml',
        previewSha256: 'c'.repeat(64),
        previewByteLength: 456,
        width: 200,
        height: 100,
      },
    });
    const presignRead = vi.fn(async () => 'https://private.example/preview');
    const result = await purchaseArtworkPreview(
      merchant,
      { purchaseId, assetId },
      {
        getAuthorizedArtwork: async () => asset,
        storage: { presignRead },
        clock: () => new Date('2026-10-20T10:00:00.000Z'),
      },
    );
    expect(presignRead).toHaveBeenCalledWith({
      key: 'private/preview.png',
      expiresAt: new Date('2026-10-20T10:02:00.000Z'),
    });
    expect(result).toEqual({
      url: 'https://private.example/preview',
      expiresAt: '2026-10-20T10:02:00.000Z',
      sha256: 'c'.repeat(64),
      byteLength: 456,
      contentType: 'image/png',
      aspectRatio: 2,
    });
  });
  it('refuses a corrupt preview geometry before exposing a signed derivative URL', async () => {
    const asset = artworkRow({
      assetId,
      shopId: 'shop',
      state: 'USABLE',
      expiresAt: new Date('2026-10-20T10:02:00.000Z'),
      previewKey: 'private/preview.png',
      manifest: { ...artworkManifest, width: 200, height: 0 },
    });
    const presignRead = vi.fn();
    await expect(
      purchaseArtworkPreview(
        merchant,
        { purchaseId, assetId },
        {
          getAuthorizedArtwork: async () => asset,
          storage: { presignRead },
          clock: () => new Date('2026-10-20T10:00:00.000Z'),
        },
      ),
    ).rejects.toThrow('ARTWORK_UNAVAILABLE');
    expect(presignRead).not.toHaveBeenCalled();
  });
});
