import { createHash } from 'node:crypto';
import {
  type ArtworkInspection,
  type ArtworkStorage,
  createMerchantPreviewCapture,
  type MerchantPreviewStore,
} from '@insignia/application';
import type { CatalogProduct } from '@insignia/shopify';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import type { createMerchantConfigService, PublicationPreviewSources } from '../merchant-config.js';
import type { AdminActor } from './contracts.js';

type MerchantConfigInput = Parameters<typeof createMerchantConfigService>[0];
export type PublicationPreviewCapture = NonNullable<MerchantConfigInput['capturePublicationPreviews']>;
export type PublicationPreviewPrefetch = NonNullable<MerchantConfigInput['prefetchPublicationPreviews']>;
type PreviewSource = { bytes: Uint8Array; inspection: ArtworkInspection };
type DraftRequest = Parameters<PublicationPreviewPrefetch>[1];

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** Authenticated server composition only. No browser URL/key/inspection authority. */
export function createMerchantPublicationPreviews(input: {
  store: MerchantPreviewStore;
  storage(): Promise<ArtworkStorage>;
  current(actor: AdminActor): Promise<void>;
  readProduct(actor: AdminActor, productId: string): Promise<CatalogProduct | null>;
  readImage(product: CatalogProduct, imageRevisionId: string): Promise<Uint8Array | null>;
  readUploadedImage?(actor: AdminActor, productId: string, imageRevisionId: string): Promise<Uint8Array>;
  inspect(bytes: Uint8Array): Promise<ArtworkInspection>;
}): { capture: PublicationPreviewCapture; prefetch: PublicationPreviewPrefetch } {
  function scoped(actor: AdminActor, request: DraftRequest) {
    const scope = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      kind: 'merchant' as const,
    };
    const deadline = Math.min(actor.expiresAtMs, Date.now() + 60_000);
    async function current() {
      if (
        !actor.canRead ||
        !actor.canEdit ||
        Date.now() >= deadline ||
        actor.tenantShopId !== scope.shopId ||
        actor.installationGeneration !== scope.installationGeneration
      )
        throw new Error('Publication preview authorization unavailable');
      await input.current(actor);
    }
    /** The draft's images in canonical order; conflicting dimensions throw. */
    function ordered() {
      const images = new Map<string, { width: number; height: number }>();
      for (const view of (request.draft.geometry as GeometryV1).views) {
        for (const image of [...(view.image ? [view.image] : []), ...view.variantImages.map((v) => v.image)]) {
          const previous = images.get(image.revisionId);
          if (previous && (previous.width !== image.width || previous.height !== image.height))
            throw new Error('Publication preview dimensions conflict');
          images.set(image.revisionId, { width: image.width, height: image.height });
        }
      }
      return [...images.entries()].sort(([a], [b]) => a.localeCompare(b));
    }
    let product: Promise<CatalogProduct | null> | undefined;
    /** One image's original bytes, as the merchant's own media or the product's Shopify image. */
    async function source(imageRevisionId: string) {
      await current();
      if (imageRevisionId.startsWith('upload_')) {
        if (!input.readUploadedImage) throw new Error('Private product media unavailable');
        const bytes = await input.readUploadedImage(actor, request.productId, imageRevisionId);
        await current();
        return bytes;
      }
      product ??= input.readProduct(actor, request.productId);
      const found = await product;
      if (!found || found.id !== request.productId) throw new Error('Publication preview product unavailable');
      const bytes = await input.readImage(found, imageRevisionId);
      await current();
      return bytes;
    }
    // The private host admits one decoder. Overlap independent IO, never
    // concurrent inspection RPCs that the host would reject as unavailable.
    let inspecting = Promise.resolve();
    function inspect(bytes: Uint8Array, dimensions: { width: number; height: number }) {
      const result = inspecting.then(async () => {
        await current();
        const inspected = await input.inspect(bytes);
        await current();
        if (inspected.width !== dimensions.width || inspected.height !== dimensions.height)
          throw new Error('Product image dimensions changed. Review the draft before publication.');
        return inspected;
      });
      inspecting = result.then(
        () => {},
        () => {},
      );
      return result;
    }
    return { scope, current, ordered, source, inspect };
  }

  /** #656 O3: reads each image of this exact draft and inspects it, with no effect: no preview row, claim
   * or stored object. It runs while the publish's gates are still being checked; anything that fails or
   * finds nothing is left out, and capture then reads and inspects that image itself, as before. */
  const prefetch: PublicationPreviewPrefetch = (actor, request) => {
    const identity = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      productId: request.productId,
      configId: request.configId,
      draftVersion: request.draftVersion,
    };
    const reader = scoped(actor, request);
    let ordered: ReturnType<typeof reader.ordered>;
    try {
      ordered = reader.ordered();
    } catch {
      return { ...identity, images: new Map() };
    }
    const images = new Map<string, Promise<PreviewSource | null>>();
    // In the same bounded groups as capture.
    let previous: Promise<unknown> = Promise.resolve();
    for (let offset = 0; offset < ordered.length; offset += 3) {
      const group = ordered.slice(offset, offset + 3).map(([imageRevisionId, dimensions]) => {
        const read = previous.then(async (): Promise<PreviewSource | null> => {
          const found = await reader.source(imageRevisionId);
          if (!found) return null;
          const bytes = Uint8Array.from(found);
          return { bytes, inspection: await reader.inspect(Uint8Array.from(bytes), dimensions) };
        });
        const settled = read.catch(() => null);
        images.set(imageRevisionId, settled);
        return settled;
      });
      previous = Promise.all(group);
    }
    return { ...identity, images };
  };

  const capture: PublicationPreviewCapture = async (actor, request) => {
    const { scope, current, source, inspect, ...draft } = scoped(actor, request);
    await current();
    const productId = /^gid:\/\/shopify\/Product\/([1-9][0-9]{0,19})$/.exec(request.productId)?.[1];
    if (!productId) throw new Error('Publication preview product unavailable');
    const ordered = draft.ordered();
    if (!ordered.length) return [];
    // #656 O3: sources read ahead for this exact tenant, installation and draft only. Every one has settled
    // before capture inspects anything itself, so inspections never overlap.
    const ahead: PublicationPreviewSources | undefined =
      request.sources &&
      request.sources.shopId === scope.shopId &&
      request.sources.installationGeneration === scope.installationGeneration &&
      request.sources.productId === request.productId &&
      request.sources.configId === request.configId &&
      request.sources.draftVersion === request.draftVersion
        ? request.sources
        : undefined;
    if (ahead) await Promise.all(ahead.images.values());
    const storage = await input.storage();
    await current();
    const bindings: { imageRevisionId: string; assetId: string }[] = [];
    const captureImage = async ([imageRevisionId, dimensions]: (typeof ordered)[number]) => {
      await current();
      const hex = createHash('sha256')
        .update(
          JSON.stringify([
            'merchant-preview-v1',
            scope.shopId,
            scope.installationGeneration,
            request.configId,
            request.draftVersion,
            request.idempotencyKey,
            productId,
            imageRevisionId,
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      const assetId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const ready = (await ahead?.images.get(imageRevisionId)) ?? null;
      const capture = createMerchantPreviewCapture({
        store: input.store,
        storage,
        readImage: async (owned, id, ref) => {
          if (
            owned.shopId !== scope.shopId ||
            owned.installationGeneration !== scope.installationGeneration ||
            id !== productId ||
            ref !== imageRevisionId
          )
            throw new Error('Publication preview scope changed');
          if (!ready) return source(ref);
          await current();
          return Uint8Array.from(ready.bytes);
        },
        inspect: async (bytes) => {
          // A read-ahead inspection stands only for the exact bytes it inspected.
          if (!ready || !sameBytes(bytes, ready.bytes)) return inspect(bytes, dimensions);
          await current();
          if (ready.inspection.width !== dimensions.width || ready.inspection.height !== dimensions.height)
            throw new Error('Product image dimensions changed. Review the draft before publication.');
          return ready.inspection;
        },
      });
      const row = await capture.capture(scope, { assetId, productId, imageRevisionId });
      await current();
      if (row) {
        if (row.manifest?.width !== dimensions.width || row.manifest.height !== dimensions.height)
          throw new Error('Publication preview dimensions conflict');
        return { imageRevisionId, assetId };
      }
      return null;
    };
    // Drain each bounded group before reporting failure: immutable in-flight claims
    // must settle before the same publication can be resumed. Never schedule the
    // following group after a failure; identity and returned order stay canonical.
    for (let offset = 0; offset < ordered.length; offset += 3) {
      const captured = await Promise.allSettled(ordered.slice(offset, offset + 3).map(captureImage));
      for (const result of captured) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) bindings.push(result.value);
      }
    }
    return bindings;
  };
  return { capture, prefetch };
}

/** The capture alone, for compositions without the read-ahead. */
export function createMerchantPublicationCapture(
  input: Parameters<typeof createMerchantPublicationPreviews>[0],
): PublicationPreviewCapture {
  return createMerchantPublicationPreviews(input).capture;
}
