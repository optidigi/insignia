import { BUYER_CART_CAPACITY } from '@insignia/contracts';
import type { ArtworkRecord, ArtworkStorage } from '../artwork/artwork.js';

/** From the merchant session, never browser-supplied. */
export type PurchaseMerchant = { shopId: string; installationGeneration: string; kind: 'merchant'; ownerHash?: string };
export type PurchaseArtworkAttachment = {
  purchaseId: string;
  expectedVersion: number;
  groupIndex: number;
  placementId: string;
  assetId: string;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function merchant(scope: PurchaseMerchant): void {
  if (scope.kind !== 'merchant' || !scope.shopId || !/^[1-9][0-9]*$/.test(scope.installationGeneration))
    throw new Error('MERCHANT_REQUIRED');
}
function versioned(input: { purchaseId: string; expectedVersion: number }): void {
  if (!uuid.test(input.purchaseId) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw new Error('INVALID_ARTWORK_COMMAND');
}
/** The repository does the version check, asset checks and lock state in one transaction. */
export async function attachPurchaseArtwork<T>(
  scope: PurchaseMerchant,
  input: PurchaseArtworkAttachment,
  store: {
    appendArtwork(scope: PurchaseMerchant, input: PurchaseArtworkAttachment & { ownerHash: string }): Promise<T>;
  },
): Promise<T> {
  merchant(scope);
  versioned(input);
  if (
    !scope.ownerHash ||
    !/^[a-f0-9]{64}$/.test(scope.ownerHash) ||
    !uuid.test(input.assetId) ||
    !Number.isInteger(input.groupIndex) ||
    input.groupIndex < 0 ||
    input.groupIndex >= BUYER_CART_CAPACITY.variants ||
    !input.placementId ||
    input.placementId.length > 128
  )
    throw new Error('INVALID_ARTWORK_COMMAND');
  return store.appendArtwork(scope, { ...input, ownerHash: scope.ownerHash });
}
export type PurchaseArtworkAccessPorts = {
  getAuthorizedArtwork(
    scope: PurchaseMerchant,
    input: { purchaseId: string; assetId: string },
  ): Promise<ArtworkRecord | null>;
  storage: Pick<ArtworkStorage, 'presignRead'>;
  clock?: () => Date;
};
/** Older pages send neither. */
export type PurchaseArtworkUse = {
  place?: { groupIndex: number; placementId: string } | undefined;
  history?: boolean | undefined;
};
export type PurchaseArtworkTakingPorts = PurchaseArtworkAccessPorts & {
  /** `take` ends the shopper's chance to change the file, before its link is given out. */
  takeArtwork(
    scope: PurchaseMerchant,
    input: { purchaseId: string; assetId: string; take: boolean } & PurchaseArtworkUse,
  ): Promise<void>;
};
async function purchasedAsset(
  scope: PurchaseMerchant,
  input: { purchaseId: string; assetId: string },
  ports: PurchaseArtworkAccessPorts,
) {
  merchant(scope);
  if (!uuid.test(input.purchaseId) || !uuid.test(input.assetId)) throw new Error('INVALID_ARTWORK_COMMAND');
  const asset = await ports.getAuthorizedArtwork(scope, input);
  const now = (ports.clock ?? (() => new Date()))();
  if (
    !asset ||
    asset.assetId !== input.assetId ||
    asset.shopId !== scope.shopId ||
    asset.state !== 'USABLE' ||
    !asset.manifest ||
    !Number.isFinite(+now) ||
    !Number.isFinite(+asset.expiresAt) ||
    asset.expiresAt <= now
  )
    throw new Error('ARTWORK_UNAVAILABLE');
  const expiresAt = new Date(Math.min(+now + 5 * 60_000, +asset.expiresAt));
  return { asset, manifest: asset.manifest, expiresAt };
}
const DOWNLOAD_NAME = /^[^\p{C}\p{Zl}\p{Zp}/\\:*?"<>|.][^\p{C}\p{Zl}\p{Zp}/\\:*?"<>|]{0,239}$/u;
/** Purchase-specific authorization permits original guest artwork only through its retained binding. */
export async function purchaseArtworkDownload(
  scope: PurchaseMerchant,
  input: { purchaseId: string; assetId: string; name?: string | undefined } & PurchaseArtworkUse,
  ports: PurchaseArtworkTakingPorts,
) {
  const { asset, manifest, expiresAt } = await purchasedAsset(
    scope,
    { purchaseId: input.purchaseId, assetId: input.assetId },
    ports,
  );
  await ports.takeArtwork(scope, {
    purchaseId: input.purchaseId,
    assetId: input.assetId,
    place: input.place,
    history: input.history,
    take: true,
  });
  const name = input.name && DOWNLOAD_NAME.test(input.name) ? input.name : `artwork-${asset.assetId}`;
  const extension = manifest.mimeType === 'image/svg+xml' ? 'svg' : manifest.mimeType === 'image/png' ? 'png' : 'jpg';
  return {
    url: await ports.storage.presignRead({
      key: asset.originalKey,
      expiresAt,
      downloadFilename: `${name}.${extension}`,
    }),
    expiresAt: expiresAt.toISOString(),
    sha256: manifest.sha256,
    byteLength: manifest.byteLength,
    contentType: manifest.mimeType,
  };
}
/** With `sheet`, this takes the file like a download does. */
export async function purchaseArtworkStorePreview(
  scope: PurchaseMerchant,
  input: { purchaseId: string; assetId: string; sheet: boolean } & PurchaseArtworkUse,
  ports: PurchaseArtworkTakingPorts,
) {
  const { purchaseId, assetId, sheet, ...use } = input;
  const file = { purchaseId, assetId };
  await purchasedAsset(scope, file, ports);
  // A page from before places were sent may be making a sheet, so it counts as one.
  await ports.takeArtwork(scope, { ...file, ...use, take: sheet || (!use.place && !use.history) });
  return purchaseArtworkPreview(scope, file, ports);
}
/** Private SVG originals are download-only; previews use the raster derivative. */
export async function purchaseArtworkPreview(
  scope: PurchaseMerchant,
  input: { purchaseId: string; assetId: string },
  ports: PurchaseArtworkAccessPorts,
) {
  const { asset, manifest, expiresAt } = await purchasedAsset(scope, input, ports);
  if (
    !Number.isFinite(manifest.width) ||
    !Number.isFinite(manifest.height) ||
    manifest.width <= 0 ||
    manifest.height <= 0
  )
    throw new Error('ARTWORK_UNAVAILABLE');
  return {
    url: await ports.storage.presignRead({ key: asset.previewKey, expiresAt }),
    expiresAt: expiresAt.toISOString(),
    sha256: manifest.previewSha256,
    byteLength: manifest.previewByteLength,
    contentType: 'image/png' as const,
    aspectRatio: manifest.width / manifest.height,
  };
}
