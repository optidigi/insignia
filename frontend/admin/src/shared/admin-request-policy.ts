import { MERCHANT_PHOTO_TOKEN_MARGIN_MS } from '@insignia/contracts';

const ordinary = Object.freeze({ timeoutMs: 10000, minimumValidityMs: 2000 });
// #468: a publish, or a take-off, is sent with the ordinary token window. Its steps may run on the server for up to
// 60 s after it accepts the request, past the token's expiry (owner decision, 25 Nov 2026); near that
// limit the server answers `resend` with the validity its next request needs. The deadline covers that
// 60 s plus the longest token wait (a resend waits up to ~31 s for a new 60 s token) and the network.
const publication = Object.freeze({ timeoutMs: 95000, minimumValidityMs: 2000 });
// A photo's time follows its size: the ordinary budget, a token wait, and sending it twice at 100 KB/s, because a
// token used up during the first send means a second one (401). A slower send of the largest photo (5 MiB) would
// outlive any token, so more time would not help. Its token must also outlast the margin the server asks for.
const uploadBytesPerMs = 50;
const photoValidityMs = MERCHANT_PHOTO_TOKEN_MARGIN_MS + ordinary.minimumValidityMs;
// App Bridge session tokens live 60 s; a larger requirement could never be met.
const longestValidityMs = 50000;

/** Scheduling only. Real signature, expiry and authority checks remain server-side. */
export function adminRequestPolicy(path: string, init: RequestInit = {}, resendValidityMs?: number) {
  // A new method price goes live in every product at once: hundreds of large ones take longer than the ordinary budget.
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
    } catch {
      /* Malformed requests retain the ordinary budget and server validation. */
    }
  }
  if (init.body instanceof Blob)
    return Object.freeze({
      minimumValidityMs: photoValidityMs,
      timeoutMs: ordinary.timeoutMs + photoValidityMs + Math.ceil(init.body.size / uploadBytesPerMs),
    });
  return ordinary;
}
