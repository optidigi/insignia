import type { ArtworkStorage, MerchantPreviewStore } from '@insignia/application';
import { type GeometryV1, validateGeometry } from '@insignia/visualizer/geometry';

type Scope = { shopId: string; installationGeneration: string };
type PreviewStorage = Pick<ArtworkStorage, 'presignRead'>;
const SIGNING_BATCH_SIZE = 8;

export type FrozenPreviewReader = ReturnType<typeof createFrozenPreviewReader>;
/**
 * Callers authenticate and select the revision server-side. Only immutable revision bindings
 * supply keys; live catalog URLs never fill gaps.
 */
export function createFrozenPreviewReader(input: {
  store: Pick<MerchantPreviewStore, 'getForRevision'>;
  storage: PreviewStorage | (() => Promise<PreviewStorage>);
  clock?: () => Date;
}) {
  const clock = input.clock ?? (() => new Date());
  return async (
    scope: Scope,
    target: { productId: string; revisionId: string; geometry: GeometryV1; retainUntil?: Date },
  ) => {
    const now = clock();
    const expiresAt = new Date(Math.min(+now + 60000, +(target.retainUntil ?? new Date(+now + 60000))));
    if (!Number.isFinite(+expiresAt) || +expiresAt <= +now) return {};
    const geometry = validateGeometry(target.geometry);
    const references = geometry.views.flatMap((view) => [
      ...(view.image ? [view.image] : []),
      ...view.variantImages.map((item) => item.image),
    ]);
    const rows = await input.store
      .getForRevision(scope, {
        productId: target.productId,
        revisionId: target.revisionId,
      })
      .catch(() => []);
    const photos = rows.filter((row) => {
      const refs = references.filter((ref) => ref.revisionId === row.imageRevisionId);
      return (
        row.shopId === scope.shopId &&
        row.installationGeneration === scope.installationGeneration &&
        row.productId === target.productId &&
        row.state === 'USABLE' &&
        row.claimId === null &&
        !!row.manifest &&
        refs.length > 0 &&
        refs.every((ref) => ref.width === row.manifest?.width && ref.height === row.manifest?.height) &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.assetId) &&
        row.previewKey ===
          `previews/merchant-previews/${scope.shopId}/${scope.installationGeneration}/${row.assetId}.png`
      );
    });
    const source = input.storage;
    let storage = typeof source === 'function' ? undefined : source;
    const urls: Record<string, string> = {};
    for (let next = 0; next < photos.length; ) {
      // Try the profile for each eligible photo until it opens. The first signature warms the client.
      const size = typeof source === 'function' && storage ? SIGNING_BATCH_SIZE : 1;
      const batch = photos.slice(next, next + size);
      next += batch.length;
      let signer: PreviewStorage;
      try {
        signer = storage ??= typeof source === 'function' ? await source() : source;
      } catch {
        continue;
      }
      const signed = await Promise.all(
        batch.map(async ({ imageRevisionId, previewKey }) => {
          try {
            return { imageRevisionId, url: await signer.presignRead({ key: previewKey, expiresAt }) };
          } catch {
            // Optional display failure cannot block a valid configuration or purchase view.
          }
        }),
      );
      for (const photo of signed) {
        if (photo) urls[photo.imageRevisionId] = photo.url;
      }
    }
    return urls;
  };
}
