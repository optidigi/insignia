export const MINUTE_MS = 60_000;
const MAX_KEYS = 10_000;

/** Counts requests per key, in memory only, and forgets them when the next period begins. Refuses the ones above `limit`. */
export function createRequestLimit(limit: number, now: () => number, periodMs = MINUTE_MS) {
  let period = 0;
  const used = new Map<string, number>();
  return (key: string): boolean => {
    const current = Math.floor(now() / periodMs);
    if (current !== period) {
      period = current;
      used.clear();
    }
    const count = (used.get(key) ?? 0) + 1;
    if (count > limit || (count === 1 && used.size >= MAX_KEYS)) return false;
    used.set(key, count);
    return true;
  };
}
/** The same per visitor. A request without a readable address passes. */
export function createVisitorLimit(
  limit: number,
  visitorKey: (request: Request) => Uint8Array | null,
  now: () => number,
  periodMs = MINUTE_MS,
) {
  const admit = createRequestLimit(limit, now, periodMs);
  return (request: Request): boolean => {
    const key = visitorKey(request);
    return !key || admit(Buffer.from(key).toString('base64'));
  };
}
