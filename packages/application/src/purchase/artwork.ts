import type { ArtworkRecord, ArtworkStorage } from '../artwork/artwork.js';

/** Constructed from authenticated merchant session authority, never browser-supplied scope. */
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
/** The repository serializes CAS, asset ownership/usability and lock state in one transaction. */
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
    input.groupIndex > 31 ||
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
/** What the store wants a file for: the place it is for, or a look in the history. Older pages say neither. */
export type PurchaseArtworkUse = {
  place?: { groupIndex: number; placementId: string } | undefined;
  history?: boolean | undefined;
};
export type PurchaseArtworkTakingPorts = PurchaseArtworkAccessPorts & {
  /** Refuses a file that was changed since. `take` ends the shopper's chance to change it, before its link is given out. */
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
/** A plain file name: no path, no control or unpaired character, nothing a file system refuses. */
const DOWNLOAD_NAME = /^[^\p{C}\p{Zl}\p{Zp}/\\:*?"<>|.][^\p{C}\p{Zl}\p{Zp}/\\:*?"<>|]{0,239}$/u;
/** Purchase-specific authorization permits original guest artwork only through its retained binding. */
export async function purchaseArtworkDownload(
  scope: PurchaseMerchant,
  /** `name`: the file's name without its extension, as the orders page words it. An unusable one is ignored. */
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
/** A preview for the store. Making a production sheet with it (`sheet`) takes the file, as a download does. */
export async function purchaseArtworkStorePreview(
  scope: PurchaseMerchant,
  input: { purchaseId: string; assetId: string; sheet: boolean } & PurchaseArtworkUse,
  ports: PurchaseArtworkTakingPorts,
) {
  const { purchaseId, assetId, sheet, ...use } = input;
  const file = { purchaseId, assetId };
  await purchasedAsset(scope, file, ports);
  // A page from before places were sent doesn't say whether this is for a sheet, so it counts as one.
  await ports.takeArtwork(scope, { ...file, ...use, take: sheet || (!use.place && !use.history) });
  return purchaseArtworkPreview(scope, file, ports);
}
/** Browser previews use the verified raster derivative; private SVG originals are download-only. */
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
