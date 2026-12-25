import { MERCHANT_PHOTO_TOKEN_MARGIN_MS } from '@insignia/contracts';

const ordinary = Object.freeze({ timeoutMs: 10000, minimumValidityMs: 2000 });
// A publish or take-off may run for 60 s on the server after it is accepted: the deadline covers that, the longest
// token wait and the network.
const publication = Object.freeze({ timeoutMs: 95000, minimumValidityMs: 2000 });
// A photo's budget covers a token wait and sending it twice at 100 KB/s, because a token used up during the first
// send means a second one.
const uploadBytesPerMs = 50;
const photoValidityMs = MERCHANT_PHOTO_TOKEN_MARGIN_MS + ordinary.minimumValidityMs;
// App Bridge session tokens live 60 s; a larger requirement could never be met.
const longestValidityMs = 50000;

/** Scheduling only: signature, expiry and authority are checked server-side. */
export function adminRequestPolicy(path: string, init: RequestInit = {}, resendValidityMs?: number) {
  // A new method price goes live in every product at once, which can outlast the usual budget.
  if (/^\/api\/admin\/methods\/[a-f0-9-]{36}$/i.test(path) && init.method?.toUpperCase() === 'PUT') return publication;
  if (
    /^\/api\/admin\/products\/[1-9][0-9]*\/config$/.test(path) &&
    init.method?.toUpperCase() === 'POST' &&
    typeof init.body === 'string'
  ) {
    try {
      const body: unknown = JSON.parse(init.body);
      if (
        body &&
        typeof body === 'object' &&
        'action' in body &&
        (body.action === 'publish' || body.action === 'take-off')
      )
        return resendValidityMs === undefined || !Number.isFinite(resendValidityMs)
          ? publication
          : Object.freeze({
              timeoutMs: publication.timeoutMs,
              minimumValidityMs: Math.min(Math.max(resendValidityMs, publication.minimumValidityMs), longestValidityMs),
            });
    } catch {}
  }
  if (init.body instanceof Blob)
    return Object.freeze({
      minimumValidityMs: photoValidityMs,
      timeoutMs: ordinary.timeoutMs + photoValidityMs + Math.ceil(init.body.size / uploadBytesPerMs),
    });
  return ordinary;
}
