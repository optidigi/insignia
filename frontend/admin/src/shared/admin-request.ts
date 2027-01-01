import {
  ORDERS_PERMISSION_REQUIRED,
  READ_PERMISSION_REQUIRED,
} from '../../../../apps/web/src/shared/config-rejection.ts';
import { noteAccess } from './admin-menu.ts';
import { adminRequestPolicy } from './admin-request-policy.ts';
import { needsRenewal, readFreshBridgeToken } from './bridge-token.ts';

// A publication never shares an ordinary request's token promise.
const tokenRequests = new Map<string, Promise<string>>();
let lastToken: string | undefined;
/** For a report that can't wait for a token because the page is leaving. */
export const heldSessionToken = () => (lastToken && !needsRenewal(lastToken, 2000) ? lastToken : undefined);
/** A token lasts a minute, so one from before a longer look at the page has expired. */
export function renewHeldSessionToken(): void {
  if (!heldSessionToken())
    sessionToken().then(
      (token) => {
        lastToken = token;
      },
      () => {},
    );
}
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
      code: typeof body.code === 'string' ? body.code : undefined,
      validationIssues: body.validationIssues,
      noEffect: body.noEffect === true,
      ...(typeof body.readyAt === 'string' ? { readyAt: body.readyAt } : {}),
    });
  return body;
}
/** Shopify was throttling or degraded; nothing happened and the action can be retried. */
export function isShopifyBusy(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'BUSY';
}
/** The account has no product rights. Another 403 can pass: a changed session, store or installation. */
export function lacksProductAccess(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === READ_PERMISSION_REQUIRED;
}
/** The same for order rights. */
export function lacksOrderAccess(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === ORDERS_PERMISSION_REQUIRED;
}
/** No HTTP answer after the request was sent: its effect is unknown. */
export function isUnansweredRequest(error: unknown): boolean {
  return (
    !!error && typeof error === 'object' && !('status' in error) && 'dispatched' in error && error.dispatched === true
  );
}
// Navigation cancels pending requests (Firefox before the next page appears), which looks like a lost connection:
// such a failure is held until 5 s after the last `beforeunload`.
const LEAVING_MS = 5000;
let leavingUntil = 0;
/** Back can restore a left page with its timers. */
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
const BUSY_WAITS_MS = [2_000, 5_000];
/** Signing setup consumes a single-use owner allocation, including ambiguous replies. */
const singleAttempt = (path: string, init: RequestInit) =>
  path === '/api/admin/signing' && init.method?.toUpperCase() === 'POST';
/** The artwork upload client repeats its own requests. */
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
/** BUSY means nothing happened, so the same request is sent again, at most twice. `stopRepeating` ends the waiting
 * but never cancels a request already sent. */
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
const UNANSWERED_WAIT_MS = 2_000;
/** Sent once more on no answer or a server error: the same key and bytes are safe either way. Not for publish or
 * take-off, which are followed instead. */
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
        lastToken = token;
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
      try {
        const value = await jsonResponse<T>(response);
        noteAccess(path, value as object, true);
        return value;
      } catch (error) {
        noteAccess(path, error as object, false);
        throw error;
      }
    },
    init.signal,
    policy.timeoutMs,
  );
}
