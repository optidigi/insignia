const STALL_MS = 20_000;

/**
 * Run a file download for as long as bytes keep arriving, however slow the connection. It ends with a `TimeoutError`
 * once nothing has arrived for 20 s, or with the caller's own reason. Files that share the connection share one call:
 * one of them may wait while the others still move.
 */
export async function whileMoving<T>(
  caller: AbortSignal,
  task: (signal: AbortSignal, moved: () => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException('The download stalled', 'TimeoutError')), STALL_MS);
  };
  moved();
  try {
    return await task(AbortSignal.any([caller, controller.signal]), moved);
  } finally {
    clearTimeout(timer);
    // One failed file ends the others that were still loading with it.
    controller.abort();
  }
}

/** Hand over a response body piece by piece; a refusal by `take` stops the download. */
export async function readChunks(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
  take: (chunk: Uint8Array<ArrayBuffer>) => void,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) return;
      take(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
