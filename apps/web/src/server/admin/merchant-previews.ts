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

const CAPTURE_GROUP = 3;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function createMerchantPublicationPreviews(input: {
  store: MerchantPreviewStore;
  storage(): Promise<ArtworkStorage>;
  current(actor: AdminActor): Promise<void>;
  /** `ahead`: read beside the request's own online exchange, which it must not wait for. */
  readProduct(actor: AdminActor, productId: string, ahead: boolean): Promise<CatalogProduct | null>;
  readImage(product: CatalogProduct, imageRevisionId: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  readUploadedImage?(actor: AdminActor, productId: string, imageRevisionId: string): Promise<Uint8Array>;
  inspect(bytes: Uint8Array): Promise<ArtworkInspection>;
  inspectAhead?(bytes: Uint8Array): Promise<ArtworkInspection> | null;
}): { capture: PublicationPreviewCapture; prefetch: PublicationPreviewPrefetch } {
  function scoped(actor: AdminActor, request: Omit<DraftRequest, 'signal'>, signal?: AbortSignal) {
    const scope = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      kind: 'merchant' as const,
    };
    const deadline = Math.min(actor.expiresAtMs, Date.now() + 60_000);
    async function current() {
      if (
        signal?.aborted ||
        !actor.canRead ||
        !actor.canEdit ||
        Date.now() >= deadline ||
        actor.tenantShopId !== scope.shopId ||
        actor.installationGeneration !== scope.installationGeneration
      )
        throw new Error('Publication preview authorization unavailable');
      await input.current(actor);
    }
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
    function assetId(imageRevisionId: string) {
      const hex = createHash('sha256')
        .update(
          JSON.stringify([
            'merchant-preview-v1',
            scope.shopId,
            scope.installationGeneration,
            request.configId,
            request.draftVersion,
            request.idempotencyKey,
            /^gid:\/\/shopify\/Product\/([1-9][0-9]{0,19})$/.exec(request.productId)?.[1],
            imageRevisionId,
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    let product: Promise<CatalogProduct | null> | undefined;
    async function source(imageRevisionId: string) {
      await current();
      if (imageRevisionId.startsWith('upload_')) {
        if (!input.readUploadedImage) throw new Error('Private product media unavailable');
        const bytes = await input.readUploadedImage(actor, request.productId, imageRevisionId);
        await current();
        return bytes;
      }
      product ??= input.readProduct(actor, request.productId, signal !== undefined);
      const found = await product;
      if (!found || found.id !== request.productId) throw new Error('Publication preview product unavailable');
      const bytes = await input.readImage(found, imageRevisionId, signal);
      await current();
      return bytes;
    }
    function fits(inspected: ArtworkInspection, dimensions: { width: number; height: number }) {
      if (inspected.width !== dimensions.width || inspected.height !== dimensions.height)
        throw new Error('Product image dimensions changed. Review the draft before publication.');
      return inspected;
    }
    // The host admits one decoder: overlap IO, never inspection RPCs.
    let inspecting = Promise.resolve();
    function serially<T>(run: () => Promise<T>) {
      const result = inspecting.then(run);
      inspecting = result.then(
        () => {},
        () => {},
      );
      return result;
    }
    const inspect = (bytes: Uint8Array, dimensions: { width: number; height: number }) =>
      serially(async () => {
        await current();
        const inspected = await input.inspect(bytes);
        await current();
        return fits(inspected, dimensions);
      });
    const inspectAhead = (
      bytes: Uint8Array,
      dimensions: { width: number; height: number },
      ahead: NonNullable<typeof input.inspectAhead>,
    ) =>
      serially(async () => {
        await current();
        const inspection = ahead(bytes);
        if (!inspection) return null;
        const inspected = await inspection;
        await current();
        return fits(inspected, dimensions);
      });
    return { scope, current, ordered, assetId, source, inspect, inspectAhead, fits };
  }

  const prefetch: PublicationPreviewPrefetch = (actor, request) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const held = new Map<string, Promise<PreviewSource | null>>();
    const discard = () => {
      controller.abort();
      held.clear();
    };
    if (request.signal?.aborted) discard();
    else request.signal?.addEventListener('abort', discard, { once: true });
    const reader = scoped(actor, request, signal);
    let first: ReturnType<typeof reader.ordered> = [];
    try {
      if (input.inspectAhead && !signal.aborted) first = reader.ordered().slice(0, CAPTURE_GROUP);
    } catch {}
    const started = first.map(([imageRevisionId, dimensions]) => {
      const read = (async (): Promise<PreviewSource | null> => {
        const inspectAhead = input.inspectAhead;
        if (!inspectAhead) return null;
        // Capture reads a source only for a new or still preparing row.
        const row = await input.store.get(reader.scope, reader.assetId(imageRevisionId));
        if (row && row.state !== 'PREPARING') return null;
        const found = await reader.source(imageRevisionId);
        if (!found || signal.aborted) return null;
        const bytes = Uint8Array.from(found);
        const inspection = await reader.inspectAhead(Uint8Array.from(bytes), dimensions, inspectAhead);
        return inspection && !signal.aborted ? { bytes, inspection } : null;
      })().catch(() => null);
      held.set(imageRevisionId, read);
      return read.then((value) => {
        if (!value && held.get(imageRevisionId) === read) held.delete(imageRevisionId);
      });
    });
    return {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      productId: request.productId,
      configId: request.configId,
      draftVersion: request.draftVersion,
      idempotencyKey: request.idempotencyKey,
      take(imageRevisionId) {
        const read = held.get(imageRevisionId);
        held.delete(imageRevisionId);
        return read ?? Promise.resolve(null);
      },
      held: () => held.size,
      discard,
      settled: Promise.all(started).then(() => {}),
    };
  };

  const capture: PublicationPreviewCapture = async (actor, request) => {
    const { scope, current, source, inspect, fits, ...draft } = scoped(actor, request);
    const ahead: PublicationPreviewSources | undefined =
      request.sources &&
      request.sources.shopId === scope.shopId &&
      request.sources.installationGeneration === scope.installationGeneration &&
      request.sources.productId === request.productId &&
      request.sources.configId === request.configId &&
      request.sources.draftVersion === request.draftVersion &&
      request.sources.idempotencyKey === request.idempotencyKey
        ? request.sources
        : undefined;
    if (!ahead) request.sources?.discard();
    try {
      await current();
      const productId = /^gid:\/\/shopify\/Product\/([1-9][0-9]{0,19})$/.exec(request.productId)?.[1];
      if (!productId) throw new Error('Publication preview product unavailable');
      const ordered = draft.ordered();
      if (!ordered.length) return [];
      if (ahead) await ahead.settled;
      const storage = await input.storage();
      await current();
      const bindings: { imageRevisionId: string; assetId: string }[] = [];
      const captureImage = async ([imageRevisionId, dimensions]: (typeof ordered)[number]) => {
        await current();
        const assetId = draft.assetId(imageRevisionId);
        const ready = (await ahead?.take(imageRevisionId)) ?? null;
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
            if (!ready || ready.inspection.originalSha256 !== sha256(bytes)) return inspect(bytes, dimensions);
            await current();
            return fits(ready.inspection, dimensions);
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
      // Drain each group before reporting failure: in-flight claims must settle before the
      // publication can be resumed.
      for (let offset = 0; offset < ordered.length; offset += CAPTURE_GROUP) {
        const captured = await Promise.allSettled(ordered.slice(offset, offset + CAPTURE_GROUP).map(captureImage));
        for (const result of captured) {
          if (result.status === 'rejected') throw result.reason;
          if (result.value) bindings.push(result.value);
        }
      }
      return bindings;
    } finally {
      ahead?.discard();
    }
  };
  return { capture, prefetch };
}

export function createMerchantPublicationCapture(
  input: Parameters<typeof createMerchantPublicationPreviews>[0],
): PublicationPreviewCapture {
  return createMerchantPublicationPreviews(input).capture;
}
