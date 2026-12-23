import { adminRequestPolicy } from './admin-request-policy.ts';
import { readFreshBridgeToken } from './bridge-token.ts';

// Shared per scheduling policy: a publication never shares an ordinary request's token promise.
const tokenRequests = new Map<string, Promise<string>>();
async function browserDeadline<T>(
  task: (signal: AbortSignal) => Promise<T>,
  caller?: AbortSignal | null,
  timeoutMs = 10000,
): Promise<T> {
  const controller = new AbortController();
  caller?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortCaller: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abortCaller = () => {
      controller.abort(caller?.reason);
      reject(caller?.reason ?? new DOMException('Request cancelled', 'AbortError'));
    };
    caller?.addEventListener('abort', abortCaller, { once: true });
  });
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Admin request timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([task(controller.signal), timeout, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortCaller) caller?.removeEventListener('abort', abortCaller);
  }
}
function sessionToken(forceFresh = false, policy = adminRequestPolicy('')): Promise<string> {
  const bridge = (window as unknown as { shopify?: { idToken?: () => Promise<string> } }).shopify;
  const tokenGetter = bridge?.idToken?.bind(bridge);
  if (!tokenGetter) return Promise.reject(new Error('Open this page from Shopify Admin to verify your session.'));
  const acquire = () =>
    browserDeadline(
      (signal) => readFreshBridgeToken(tokenGetter, signal, policy.minimumValidityMs),
      undefined,
      policy.timeoutMs,
    );
  if (forceFresh) return acquire();
  const key = `${policy.timeoutMs}:${policy.minimumValidityMs}`;
  let pending = tokenRequests.get(key);
  if (!pending) {
    pending = acquire().finally(() => tokenRequests.delete(key));
    tokenRequests.set(key, pending);
  }
  return pending;
}

async function jsonResponse<T>(response: Response): Promise<T> {
  let body: T & {
    code?: string;
    error?: string;
    message?: string;
    validationIssues?: { path: string; message: string }[];
    noEffect?: boolean;
    readyAt?: unknown;
  };
  try {
    body = (await response.json()) as T & { error?: string; message?: string };
  } catch {
    if (response.ok) throw new Error('Invalid successful Admin response');
    throw Object.assign(new Error(`Request failed (${response.status})`), { status: response.status });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    if (response.ok) throw new Error('Invalid successful Admin response');
    throw Object.assign(new Error(`Request failed (${response.status})`), { status: response.status });
  }
  if (!response.ok)
    throw Object.assign(new Error(body.message ?? body.error ?? `Request failed (${response.status})`), {
      status: response.status,
      // The server's stable reason (BUSY, or a config rejection code; see config-rejection.ts); callers validate it.
      code: typeof body.code === 'string' ? body.code : undefined,
      validationIssues: body.validationIssues,
      noEffect: body.noEffect === true,
      // STORE_PREPARING: when the store can publish again; callers validate it.
      ...(typeof body.readyAt === 'string' ? { readyAt: body.readyAt } : {}),
    });
  return body;
}
/** Shopify was throttling or degraded; nothing happened and the same action can be retried. */
export function isShopifyBusy(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'BUSY';
}
/** A failure without an HTTP answer after the request was actually sent: its effect is unknown.
 * Failures before dispatch (token wait, deadline, missing host) are known to have had none. */
export function isUnansweredRequest(error: unknown): boolean {
  return (
    !!error && typeof error === 'object' && !('status' in error) && 'dispatched' in error && error.dispatched === true
  );
}
// A navigation cancels this page's requests before the next page appears (Firefox does so at once), and that looks
// like a lost connection. So after `beforeunload` a failure without an HTTP answer is held back: the page keeps its
// loading state until it is gone. No event says that the merchant stayed after all (cancelled "Leave page?", Esc, a
// download, a `mailto:` link), so the hold simply ends 5 s after the last `beforeunload`; the caller then gets its
// original failure, a write's unknown outcome included. Links to a new tab send this page no `beforeunload`, links to
// `_top` do. A page restored by Back needs nothing extra: the clock kept running while it was away.
const LEAVING_MS = 5000;
let leavingUntil = 0;
/** How often this page was left; Back can restore it with its timers. */
let departures = 0;
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    leavingUntil = performance.now() + LEAVING_MS;
  });
  window.addEventListener('pagehide', () => {
    departures++;
  });
}
async function holdWhileLeaving(caller?: AbortSignal | null): Promise<void> {
  while (performance.now() < leavingUntil && !caller?.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
}
/** The waits before the second and the third try while Shopify is busy, as in the artwork upload client. */
const BUSY_WAITS_MS = [2_000, 5_000];
/** Signing setup consumes a single-use owner allocation, including ambiguous replies. */
const singleAttempt = (path: string, init: RequestInit) =>
  path === '/api/admin/signing' && init.method?.toUpperCase() === 'POST';
/** The artwork upload client repeats its own requests (artwork-upload.ts). */
const repeatsWhileBusy = (path: string, init: RequestInit) =>
  !singleAttempt(path, init) && !path.startsWith('/api/artwork');
function pause(ms: number, caller?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(caller?.reason);
    };
    const timer = setTimeout(() => {
      caller?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    caller?.addEventListener('abort', abort, { once: true });
  });
}
/**
 * Sends a request with a verified session. BUSY means that nothing happened (`busyWithoutEffect` on the server), so the
 * same request is sent again, at most twice; any other failure is the caller's. Aborting `init.signal` or leaving the
 * page ends the waiting; `stopRepeating` does that too, but never cancels a request that was already sent.
 * `resendValidityMs`: a resent publish's required session-token validity (#468).
 */
export async function authenticatedJson<T>(
  path: string,
  init: RequestInit = {},
  forceFresh = false,
  resendValidityMs?: number,
  stopRepeating?: AbortSignal,
): Promise<T> {
  const departed = departures;
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce<T>(path, init, forceFresh, resendValidityMs);
    } catch (error) {
      const wait = BUSY_WAITS_MS[attempt];
      if (!isShopifyBusy(error) || wait === undefined || !repeatsWhileBusy(path, init) || init.signal?.aborted)
        throw error;
      if (stopRepeating?.aborted) throw error;
      await pause(wait, stopRepeating ?? init.signal).catch((reason) => {
        throw stopRepeating ? error : reason;
      });
      await holdWhileLeaving(init.signal);
      if (departed !== departures || stopRepeating?.aborted) throw error;
    }
  }
}
/** The wait before a write without a clear answer is sent once more. */
const UNANSWERED_WAIT_MS = 2_000;
/**
 * Sends a write that the server does only once per idempotency key, and sends it once more (`again`) when no answer
 * came or the server failed: it may or may not have been done, and the same key and bytes are safe either way. Not for
 * publishing or taking customization off: an unanswered one is followed instead. Leaving the page ends the waiting.
 */
export async function sendKeyed<T>(
  send: (again: boolean) => Promise<T>,
  wait: (ms: number) => Promise<void> = pause,
): Promise<T> {
  const departed = departures;
  try {
    return await send(false);
  } catch (error) {
    const failed = !!error && typeof error === 'object' && 'status' in error && Number(error.status) >= 500;
    if (!failed && !isUnansweredRequest(error)) throw error;
    await wait(UNANSWERED_WAIT_MS);
    await holdWhileLeaving();
    if (departed !== departures) throw error;
    return send(true);
  }
}
async function requestOnce<T>(
  path: string,
  init: RequestInit,
  forceFresh: boolean,
  resendValidityMs?: number,
): Promise<T> {
  const policy = adminRequestPolicy(path, init, resendValidityMs);
  let dispatched = false;
  try {
    return await authenticatedRequest<T>(path, init, forceFresh, policy, (sent) => {
      dispatched = sent;
    });
  } catch (error) {
    if (error && typeof error === 'object' && !('status' in error)) {
      try {
        Object.defineProperty(error, 'dispatched', { value: dispatched, configurable: true });
      } catch {
        /* A frozen error stays unmarked, which reads as not dispatched. */
      }
      await holdWhileLeaving(init.signal);
    }
    throw error;
  }
}
function authenticatedRequest<T>(
  path: string,
  init: RequestInit,
  forceFresh: boolean,
  policy: ReturnType<typeof adminRequestPolicy>,
  dispatching: (sent: boolean) => void,
): Promise<T> {
  return browserDeadline(
    async (signal) => {
      const send = async (fresh = forceFresh) => {
        // A request answered 401 had no effect: a retry that fails before it is sent is not dispatched.
        dispatching(false);
        const token = await sessionToken(fresh, policy);
        signal.throwIfAborted();
        dispatching(true);
        return fetch(path, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            Authorization: `Bearer ${token}`,
          },
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal,
        });
      };
      let response = await send();
      if (response.status === 401 && !singleAttempt(path, init)) response = await send(true);
      return jsonResponse<T>(response);
    },
    init.signal,
    policy.timeoutMs,
  );
}
