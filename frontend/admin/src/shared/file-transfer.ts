const STALL_MS = 20_000;

/** Times out only when no bytes arrive for 20 s; files sharing the connection share one call. */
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
    controller.abort();
  }
}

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
