type InvalidBody = 'missing_body' | 'too_large' | 'invalid_json';

/** Each request owns its reader so the deadline can cancel it while a read is pending. */
export function createBoundedJsonReader(
  maxBytes: number,
  invalidBody: (kind: InvalidBody) => Error,
  { awaitCancellation = false } = {},
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  function cancel() {
    return reader?.cancel().catch(() => {});
  }
  return {
    cancel,
    async read(response: Response, mapReadError?: (error: unknown) => unknown): Promise<unknown> {
      const current = response.body?.getReader();
      if (!current) throw invalidBody('missing_body');
      reader = current;
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await current.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > maxBytes) throw invalidBody('too_large');
          chunks.push(part.value);
        }
      } catch (error) {
        const cancellation = cancel();
        if (awaitCancellation) await cancellation;
        throw mapReadError ? mapReadError(error) : error;
      } finally {
        current.releaseLock();
        reader = undefined;
      }
      const buffer = Buffer.concat(chunks, bytes);
      try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
      } catch {
        throw invalidBody('invalid_json');
      }
    },
  };
}
