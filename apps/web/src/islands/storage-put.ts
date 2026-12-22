/** Without any progress for this long, the connection is taken as dead. */
const STALL_MS = 20_000;
/**
 * The browser counts bytes as sent once they are in the device's own send buffer. The wait for storage's answer
 * therefore grows with the file: enough to empty that buffer at this many bytes per millisecond.
 */
const DRAIN_BYTES_PER_MS = 100;

/** One PUT. `onProgress` hears how many bytes have left; the answer is the HTTP status. */
export type StoragePut = (
  url: string,
  init: {
    headers: Record<string, string>;
    body: Blob;
    signal: AbortSignal;
    onProgress: (sent: number) => void;
  },
) => Promise<number>;

/** XMLHttpRequest, because fetch does not report upload progress. It sends no cookies to another origin. */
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

/** One attempt that lasts as long as it makes progress. It rejects when the connection stalls or drops. */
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
