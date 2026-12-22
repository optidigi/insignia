import { ARTWORK_MAX_BYTES, ARTWORK_UPLOAD_LINK_MS, artworkUploadMime } from '@insignia/contracts';
import { putWhileMoving, type StoragePut } from './storage-put.ts';

/** The waits before the second and the third try of a request that got no usable answer. */
const RETRY_WAITS_MS = [2_000, 5_000];
/** The server refused for the moment and did nothing. It asks for a wait of 1 or 2 s, which every wait above covers. */
function busy(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'BUSY';
}
/**
 * No answer to a request that was sent, or a server failure: it may have had its effect. Any other answer is a
 * decision that another try would not change, and so is a failure before sending (`dispatched`, admin-request.ts).
 */
function unanswered(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  if ('status' in error && typeof error.status === 'number') return error.status >= 500;
  return !('dispatched' in error) || error.dispatched !== false;
}

export type ArtworkPreview = {
  assetId: string;
  url: string;
  aspectRatio: number;
  /** The uploaded image's size in pixels; absent for a vector file. */
  pixels?: { width: number; height: number };
  expiresAt: string;
  assetExpiresAt: string;
};
export type ArtworkSelection = Pick<ArtworkPreview, 'assetId' | 'assetExpiresAt'>;
export type JsonApi = (path: string, init?: RequestInit) => Promise<unknown>;
export type ArtworkUploadProgress = 'allocating' | 'uploading' | 'processing';
/** The inspector's reasons someone can act on, under the server's own names; every other one is `inspection-rejected`. */
const REJECTION_REASONS = ['DIMENSIONS_TOO_LARGE', 'TOO_LARGE_TO_PROCESS'] as const;
export type ArtworkUploadErrorReason =
  | (typeof REJECTION_REASONS)[number]
  | 'invalid-response'
  | 'expired'
  | 'inspection-rejected'
  | 'processing-timeout'
  | 'file-format-rejected'
  | 'file-size-rejected'
  | 'upload-failed';
export class ArtworkUploadError extends Error {
  readonly reason: ArtworkUploadErrorReason;
  readonly status?: number;

  constructor(reason: ArtworkUploadErrorReason, status?: number) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}
function invalidResponse(): ArtworkUploadError {
  return new ArtworkUploadError('invalid-response');
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
  return Object.fromEntries(Object.entries(value));
}
/** A vector file's width and height are drawing units, not pixels. */
export function rasterPixels(mimeType: unknown, width: number, height: number) {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' ? { pixels: { width, height } } : {};
}
function statusResponse(value: unknown) {
  const status = object(value);
  if (typeof status.state !== 'string') throw invalidResponse();
  return { state: status.state, expiresAt: status.expiresAt, rejection: status.rejection, preview: status.preview };
}
function admissionResponse(value: unknown) {
  const admission = object(value);
  const upload = object(admission.upload);
  const headers = object(upload.headers);
  if (
    typeof admission.assetId !== 'string' ||
    !admission.assetId ||
    typeof admission.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(admission.expiresAt)) ||
    Date.parse(admission.expiresAt) <= Date.now() ||
    typeof upload.url !== 'string'
  )
    throw invalidResponse();
  const url = new URL(upload.url);
  if (url.protocol !== 'https:') throw invalidResponse();
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw invalidResponse();
    entries.push([name, value]);
  }
  return {
    assetId: admission.assetId,
    expiresAt: admission.expiresAt,
    upload: { url: upload.url, headers: Object.fromEntries(entries) },
  };
}
/** The one browser upload client: the buyer's Designer, the post-order upload page and the merchant's order page use it. */
export function createArtworkUpload(input: {
  api: JsonApi;
  /** Ask for the preview together with the status. Only the buyer routes answer it. */
  includeStatusPreview?: boolean;
  /** Storage has the file: from here `resume` can finish the upload without sending it again. */
  onPending?: (asset: ArtworkSelection) => void;
  put?: StoragePut;
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}) {
  const pause =
    input.pause ??
    ((ms, signal) =>
      new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        }, ms);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      }));
  /** `input.api`, tried again when the server was busy or, at most `repeats` times, when no answer came. */
  async function api(path: string, init: RequestInit = {}, repeats = RETRY_WAITS_MS.length): Promise<unknown> {
    let lost = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await input.api(path, init);
      } catch (error) {
        const wait = RETRY_WAITS_MS[attempt];
        const again = busy(error) || (unanswered(error) && lost++ < repeats);
        if (wait === undefined || init.signal?.aborted || !again) throw error;
        await pause(wait, init.signal ?? undefined);
      }
    }
  }
  function complete(assetId: string, signal?: AbortSignal) {
    return input.api(`/api/artwork/${assetId}/complete`, {
      method: 'POST',
      // Empty JSON API requests must not be classified as form submissions behind HTTPS proxies.
      headers: { 'Content-Type': 'application/json' },
      signal,
    });
  }
  /**
   * Stores the file, again after a stalled or dropped connection. The link only writes this asset's own key, with this
   * type and length, and may be used again while it is valid: a file that did arrive is overwritten with itself.
   */
  async function store(upload: { url: string; headers: Record<string, string> }, file: File, signal?: AbortSignal) {
    const link = new AbortController();
    const expiry = setTimeout(() => link.abort(), ARTWORK_UPLOAD_LINK_MS);
    const usable = signal ? AbortSignal.any([signal, link.signal]) : link.signal;
    try {
      for (let attempt = 0; ; attempt++) {
        // The storage request carries only its signed headers, never the Admin bearer or cookies.
        const status = await putWhileMoving(upload.url, upload.headers, file, usable, input.put).catch(() => undefined);
        if (status !== undefined && status >= 200 && status < 300) return;
        const wait = RETRY_WAITS_MS[attempt];
        const refused = status !== undefined && status < 500 && status !== 408 && status !== 429;
        if (usable.aborted || wait === undefined || refused) break;
        await pause(wait, usable).catch(() => {});
        if (usable.aborted) break;
      }
    } finally {
      clearTimeout(expiry);
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    throw new ArtworkUploadError('upload-failed');
  }
  function parsePreview(value: unknown, assetId: string, assetExpiresAt: string): ArtworkPreview {
    const preview = object(value);
    if (
      typeof preview.url !== 'string' ||
      typeof preview.width !== 'number' ||
      typeof preview.height !== 'number' ||
      typeof preview.expiresAt !== 'string'
    )
      throw invalidResponse();
    const url = new URL(preview.url);
    if (
      url.protocol !== 'https:' ||
      !Number.isFinite(preview.width) ||
      !Number.isFinite(preview.height) ||
      preview.width <= 0 ||
      preview.height <= 0 ||
      !Number.isFinite(Date.parse(preview.expiresAt)) ||
      Date.parse(preview.expiresAt) <= Date.now() ||
      !Number.isFinite(Date.parse(assetExpiresAt)) ||
      Date.parse(assetExpiresAt) <= Date.now()
    )
      throw invalidResponse();
    return {
      assetId,
      url: url.href,
      aspectRatio: preview.width / preview.height,
      ...rasterPixels(preview.mimeType, preview.width, preview.height),
      expiresAt: preview.expiresAt,
      assetExpiresAt,
    };
  }
  async function readPreview(
    assetId: string,
    assetExpiresAt: string,
    signal?: AbortSignal,
    read: JsonApi = input.api,
  ): Promise<ArtworkPreview> {
    const preview = await read(`/api/artwork/${assetId}/preview`, { signal });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return parsePreview(preview, assetId, assetExpiresAt);
  }
  async function awaitPending(
    asset: ArtworkSelection,
    onState: (state: ArtworkUploadProgress) => void,
    signal?: AbortSignal,
    stored = false,
  ): Promise<ArtworkPreview> {
    let completed = false;
    let failures = 0;
    let waitedMs = 0;
    /**
     * Whether the completion was answered. After a lost one the next status tells whether it did arrive; sending it
     * again at once could answer "expired" for a file that was refused in the meantime.
     */
    const finish = async () => {
      try {
        await complete(asset.assetId, signal);
        return true;
      } catch (error) {
        const wait = RETRY_WAITS_MS[failures++];
        if (wait === undefined || signal?.aborted || !(busy(error) || unanswered(error))) throw error;
        await pause(wait, signal);
        return false;
      }
    };
    if (stored) await finish();
    const statusPath = `/api/artwork/${asset.assetId}/status${input.includeStatusPreview ? '?includePreview=1' : ''}`;
    while (waitedMs < 240000) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (Date.parse(asset.assetExpiresAt) <= Date.now()) throw new ArtworkUploadError('expired', 410);
      const status = statusResponse(await api(statusPath, { signal }));
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (status.state === 'REJECTED')
        throw new ArtworkUploadError(
          REJECTION_REASONS.find((reason) => reason === status.rejection) ?? 'inspection-rejected',
          422,
        );
      if (
        status.state === 'DELETED' ||
        status.state === 'DELETING' ||
        (typeof status.expiresAt === 'string' && Date.parse(status.expiresAt) <= Date.now())
      )
        throw new ArtworkUploadError('expired', 410);
      if (typeof status.expiresAt !== 'string' || !Number.isFinite(Date.parse(status.expiresAt)))
        throw invalidResponse();
      if (status.state === 'USABLE') {
        if (input.includeStatusPreview && status.preview !== undefined) {
          try {
            return parsePreview(status.preview, asset.assetId, status.expiresAt);
          } catch {
            // A stale or invalid descriptor can be refreshed through the existing route.
          }
        }
        return readPreview(asset.assetId, status.expiresAt, signal, api);
      }
      if (!['UPLOADING', 'QUEUED', 'INSPECTING', 'PROMOTING'].includes(status.state)) throw invalidResponse();
      if (status.state === 'UPLOADING' && !completed) {
        completed = await finish();
        if (!completed) continue;
      }
      onState('processing');
      // Typical verified uploads finish within this short window. Keep discovery
      // latency bounded without turning a slow inspection into sustained fast polling.
      const waitMs = Math.min(waitedMs < 6000 ? 500 : 2000, 240000 - waitedMs);
      await pause(waitMs, signal);
      waitedMs += waitMs;
    }
    throw new ArtworkUploadError('processing-timeout');
  }
  return {
    resume: awaitPending,
    async renew(asset: ArtworkPreview, signal?: AbortSignal): Promise<ArtworkPreview> {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (Date.parse(asset.assetExpiresAt) <= Date.now()) throw new ArtworkUploadError('expired', 410);
      const status = statusResponse(await input.api(`/api/artwork/${asset.assetId}/status`, { signal }));
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (
        status.state !== 'USABLE' ||
        typeof status.expiresAt !== 'string' ||
        !Number.isFinite(Date.parse(status.expiresAt)) ||
        Date.parse(status.expiresAt) <= Date.now()
      )
        throw new ArtworkUploadError('expired', 410);
      return readPreview(asset.assetId, status.expiresAt, signal);
    },
    async upload(
      file: File,
      onState: (state: ArtworkUploadProgress) => void,
      signal?: AbortSignal,
    ): Promise<ArtworkPreview> {
      const contentType = artworkUploadMime(file);
      if (!contentType) throw new ArtworkUploadError('file-format-rejected');
      if (file.size < 1 || file.size > ARTWORK_MAX_BYTES) throw new ArtworkUploadError('file-size-rejected');
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      onState('allocating');
      const admitted = admissionResponse(
        await api(
          '/api/artwork',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contentType, byteLength: file.size }),
            signal,
          },
          // Each admission that did arrive takes one of the shopper's few unfinished uploads.
          1,
        ),
      );
      onState('uploading');
      await store(admitted.upload, file, signal);
      const asset = { assetId: admitted.assetId, assetExpiresAt: admitted.expiresAt };
      input.onPending?.(asset);
      onState('processing');
      return awaitPending(asset, onState, signal, true);
    },
  };
}
