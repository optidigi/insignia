const STALL_MS = 20_000;
/**
 * The browser counts bytes as sent once they are in the send buffer, so the wait for the answer
 * grows with the file.
 */
const DRAIN_BYTES_PER_MS = 100;

export type StoragePut = (
  url: string,
  init: {
    headers: Record<string, string>;
    body: Blob;
    signal: AbortSignal;
    onProgress: (sent: number) => void;
  },
) => Promise<number>;

/** XMLHttpRequest, because fetch does not report upload progress. */
const xhrPut: StoragePut = (url, { headers, body, signal, onProgress }) =>
  new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    request.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => onProgress(event.loaded);
    request.onload = () => resolve(request.status);
    request.onerror = () => reject(new TypeError('Storage connection lost'));
    request.onabort = () => reject(signal.reason);
    request.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    request.send(body);
  });

export async function putWhileMoving(
  url: string,
  headers: Record<string, string>,
  body: Blob,
  signal: AbortSignal,
  put: StoragePut = xhrPut,
): Promise<number> {
  signal.throwIfAborted();
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent = 0;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => stalled.abort(new Error('Storage connection stalled')),
      sent < body.size ? STALL_MS : STALL_MS + body.size / DRAIN_BYTES_PER_MS,
    );
  };
  wait();
  try {
    return await put(url, {
      headers,
      body,
      signal: AbortSignal.any([signal, stalled.signal]),
      onProgress(now) {
        if (now <= sent) return;
        sent = now;
        wait();
      },
    });
  } finally {
    clearTimeout(timer);
  }
}
