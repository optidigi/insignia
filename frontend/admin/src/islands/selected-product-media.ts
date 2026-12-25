import {
  type EditorProductImage,
  editorProductImageSchema,
  MERCHANT_PHOTO_MAX_BYTES,
  type PlacementProduct,
} from '@insignia/contracts';
import { z } from 'zod';
import { authenticatedJson } from '../shared/admin-request.ts';
import { readChunks, whileMoving } from '../shared/file-transfer.ts';
import { productNumber } from '../shared/product-number.ts';
import { StoredPreviewUnreadableError } from '../shared/stored-preview-error.ts';

const descriptorSchema = z.object({
  image: editorProductImageSchema,
  previewUrl: z.url(),
  expiresAt: z.iso.datetime(),
});
const responseSchema = z.object({ media: z.array(descriptorSchema).max(100) });
type Descriptor = z.infer<typeof descriptorSchema>;

/** Private URLs/bytes live only in memory; durable setup and write journals contain stable media identity URIs. */
export function createSelectedProductMedia(
  productId: string,
  /** The write authority an upload needs; without one, photos can only be read. */
  authority: string | null,
  options: { request?: (path: string, init?: RequestInit) => Promise<unknown>; fetchImpl?: typeof fetch } = {},
) {
  const request = options.request ?? authenticatedJson;
  const fetchImpl = options.fetchImpl ?? fetch;
  const number = productNumber(productId);
  if (!number || (authority !== null && !/^[a-f0-9]{64}$/.test(authority)))
    throw new Error('Invalid product authority');
  const lifetime = new AbortController();
  const active = () => lifetime.signal.throwIfAborted();
  async function json(path: string, init: RequestInit = {}) {
    active();
    const value = await request(path, {
      ...init,
      signal: init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal,
    });
    active();
    return value;
  }
  async function read(url: string, signal: AbortSignal) {
    active();
    const response = await fetchImpl(url, {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    active();
    return response;
  }
  const endpoint = `/api/admin/products/${number}/media`;
  const originals = new Map<string, EditorProductImage>();
  const visible = new Map<string, EditorProductImage>();
  const files = new Map<string, Blob>();
  /** The current preview descriptors of the uploads in `ids` that are still there; the server leaves out a gone one. */
  async function describe(ids: readonly string[]) {
    const media: Descriptor[] = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const result = responseSchema.parse(await json(`${endpoint}?ids=${encodeURIComponent(batch.join(','))}`));
      if (
        new Set(result.media.map((entry) => entry.image.id)).size !== result.media.length ||
        result.media.some((entry) => !batch.includes(entry.image.id))
      )
        throw new Error('Preview media ownership changed');
      media.push(...result.media);
    }
    return media;
  }
  /**
   * Fetch one preview. `expiresAt` is the presigned URL's lifetime on the server's clock, so the browser clock is no
   * judge of it (a merchant whose clock runs fast must still be able to use uploads); the storage provider is. An
   * expired URL is refused (403, or a blocked cross-origin answer), which is `'refused'`. Aborts, timeouts and
   * other failures are not a refusal and propagate.
   */
  async function load(
    descriptor: Descriptor,
    signal: AbortSignal,
    moved: () => void,
  ): Promise<EditorProductImage | 'refused'> {
    active();
    if (!descriptor.image.id.startsWith('upload_')) throw new Error('Preview media is unavailable');
    let response: Response;
    try {
      response = await read(descriptor.previewUrl, signal);
    } catch (cause) {
      active();
      if (cause instanceof TypeError) return 'refused';
      throw cause;
    }
    if (response.status === 403) return 'refused';
    const type = response.headers.get('Content-Type');
    if (!response.ok || !response.body || !type?.startsWith('image/')) throw new Error('Private preview unavailable');
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    await readChunks(response.body, signal, (chunk) => {
      moved();
      size += chunk.byteLength;
      if (size > 10 * 1024 * 1024) throw new Error('Private preview unavailable');
      chunks.push(chunk);
    });
    active();
    if (!size) throw new Error('Private preview unavailable');
    const blob = new Blob(chunks, { type });
    const url = URL.createObjectURL(blob);
    files.set(url, blob);
    originals.set(descriptor.image.id, descriptor.image);
    const image = { ...descriptor.image, url };
    visible.set(image.id, image);
    return image;
  }
  const loadAll = (descriptors: readonly Descriptor[]) =>
    whileMoving(lifetime.signal, (signal, moved) =>
      Promise.all(descriptors.map((descriptor) => load(descriptor, signal, moved))),
    );
  /** Load descriptors; the refused ones are re-described together in one request and tried once more. */
  async function prepareAll(descriptors: readonly Descriptor[]): Promise<EditorProductImage[]> {
    const first = await loadAll(descriptors);
    const refused = descriptors.filter((_, index) => first[index] === 'refused').map((entry) => entry.image.id);
    if (!refused.length) return first as EditorProductImage[];
    const fresh = await describe(refused);
    const second = await loadAll(fresh);
    return first.map((image, index) => {
      const loaded =
        image === 'refused'
          ? second[fresh.findIndex((entry) => entry.image.id === descriptors[index]?.image.id)]
          : image;
      if (!loaded || loaded === 'refused') throw new Error('Private preview unavailable');
      return loaded;
    });
  }
  async function prepare(descriptor: Descriptor) {
    const [image] = await prepareAll([descriptor]);
    if (!image) throw new Error('Preview media is unavailable');
    return image;
  }
  /** Makes the uploads among `images` visible and returns them, without those that are gone. */
  async function hydrate(images: readonly EditorProductImage[]) {
    active();
    const ids = [...new Set(images.filter((image) => image.id.startsWith('upload_')).map((image) => image.id))];
    if (!ids.length) return [];
    return prepareAll(await describe(ids));
  }
  async function upload(prepared: EditorProductImage) {
    active();
    if (!authority) throw new Error('Invalid product authority');
    // The selected picker already decodes/downsizes images. Send a bounded PNG to the isolated server inspector.
    let bytes: Blob;
    if (prepared.url.startsWith('data:')) {
      // Decode the picker's local image in memory. fetch(data:) is a connection
      // and is intentionally forbidden by the product page's connect-src policy.
      if (prepared.url.length > 1_000_000) throw new Error('Invalid prepared photo');
      const encoded = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(prepared.url);
      const mimeType = encoded?.[1],
        base64 = encoded?.[2];
      if (!mimeType || !base64) throw new Error('Invalid prepared photo');
      bytes = new Blob([Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))], {
        type: mimeType,
      });
    } else {
      const source = await read(prepared.url, AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]));
      if (!source.ok) throw new Error('Image preparation unavailable');
      bytes = await source.blob();
    }
    active();
    const bitmap = await createImageBitmap(bytes);
    let png: Blob;
    try {
      active();
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Image preparation unavailable');
      context.drawImage(bitmap, 0, 0);
      png = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('PNG preparation failed'))), 'image/png'),
      );
    } finally {
      bitmap.close();
    }
    active();
    if (!png.size || png.size > MERCHANT_PHOTO_MAX_BYTES) throw new Error('Prepared photo exceeds supported size');
    const result = descriptorSchema.parse(
      await json(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'Idempotency-Key': prepared.id,
          'X-Insignia-Setup-Authority': authority,
        },
        body: png,
      }),
    );
    // The server already stored this photo; a failed read-back must not read as a failed upload.
    const image = await prepare(result).catch((cause: unknown) => {
      active();
      throw new StoredPreviewUnreadableError({ cause });
    });
    return { ...image, alt: prepared.alt };
  }
  function canonical(product: PlacementProduct): PlacementProduct {
    active();
    const byVisibleUrl = new Map(product.images.map((image) => [image.url, image]));
    const canonicalUrl = (url: string) => {
      const image = byVisibleUrl.get(url);
      if (!image?.id.startsWith('upload_')) return url;
      const original = originals.get(image.id);
      if (!original) throw new Error('Reload owned preview media before saving');
      return original.url;
    };
    return {
      ...product,
      images: product.images.map((image) =>
        image.id.startsWith('upload_') ? { ...image, url: canonicalUrl(image.url) } : image,
      ),
      views: product.views.map((view) => ({
        ...view,
        imageUrl: canonicalUrl(view.imageUrl),
        ...(view.calibration
          ? { calibration: { ...view.calibration, imageUrl: canonicalUrl(view.calibration.imageUrl) } }
          : {}),
      })),
    };
  }
  function display(product: PlacementProduct): PlacementProduct {
    active();
    const byCanonicalUrl = new Map(product.images.map((image) => [image.url, image]));
    const displayUrl = (url: string) => visible.get(byCanonicalUrl.get(url)?.id ?? '')?.url ?? url;
    return {
      ...product,
      images: product.images.map((image) => ({ ...image, url: visible.get(image.id)?.url ?? image.url })),
      views: product.views.map((view) => ({
        ...view,
        imageUrl: displayUrl(view.imageUrl),
        ...(view.calibration
          ? { calibration: { ...view.calibration, imageUrl: displayUrl(view.calibration.imageUrl) } }
          : {}),
      })),
    };
  }
  return {
    hydrate,
    upload,
    canonical,
    display,
    /** The photo behind one of this library's object URLs, for a page that can't read that URL. */
    photo: (url: string) => files.get(url),
    dispose() {
      lifetime.abort();
      for (const url of files.keys()) URL.revokeObjectURL(url);
      files.clear();
      originals.clear();
      visible.clear();
    },
  };
}
