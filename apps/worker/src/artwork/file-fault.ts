import { createHash } from 'node:crypto';
import { ArtworkInspectionError } from './errors.js';
import type { inspectArtwork } from './inspection.js';

type Inspect = typeof inspectArtwork;
/** With the service's 30 seconds between attempts a file gets about five minutes. */
export const FILE_ATTEMPTS = 10;
const probe = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><rect width="16" height="8" fill="red"/></svg>',
);

/** Throws unless the inspector handles a known good file. */
export async function probeInspector(inspect: Inspect, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(10_000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const result = await inspect(probe, { signal: bounded });
  if (
    bounded.aborted ||
    result.version !== 'm6-inspection-v1' ||
    result.mimeType !== 'image/svg+xml' ||
    result.width !== 16 ||
    result.height !== 8 ||
    result.originalSha256 !== createHash('sha256').update(probe).digest('hex') ||
    result.previewMimeType !== 'image/png' ||
    !Buffer.from(result.preview)
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    throw new Error('Artwork qualification failed');
}

/**
 * Tells a failing file from a failing inspector: when the probe still passes, only this file is retried, and refused
 * after FILE_ATTEMPTS. A failing probe keeps the original UNAVAILABLE and never counts against the file.
 */
export function separateFileFaults(inspect: Inspect, onFileFailed?: (attempt: number) => void): Inspect {
  const failures = new Map<string, number>();
  return async (bytes, options = {}) => {
    try {
      const result = await inspect(bytes, options);
      failures.delete(result.originalSha256);
      return result;
    } catch (error) {
      if (!(error instanceof ArtworkInspectionError) || error.code !== 'UNAVAILABLE') throw error;
      try {
        await probeInspector(inspect, options.signal);
      } catch {
        throw error;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const attempt = (failures.get(sha256) ?? 0) + 1;
      onFileFailed?.(attempt);
      if (attempt >= FILE_ATTEMPTS) {
        failures.delete(sha256);
        throw new ArtworkInspectionError('REJECTED', 'Artwork inspection keeps failing on this file');
      }
      failures.set(sha256, attempt);
      throw new ArtworkInspectionError('FILE_FAILED', 'Artwork inspection failed on this file');
    }
  };
}
