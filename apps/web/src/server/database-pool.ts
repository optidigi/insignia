import type { PoolConfig } from 'pg';

/**
 * Time limits for the web's runtime (webhook ingress, artwork, metrics) and admin pools, the same values the buyer,
 * purchase and notification pools set. A request waits at most 5 s for a connection and 10 s for one statement:
 * the server cancels it with SQLSTATE 57014 and the client gives up with "Query read timeout" at the same time.
 * A stalled database, exhausted pool or lock pile-up then fails the request with the route's own 503 instead of
 * holding it. No statement on these pools is expected to approach 10 s: the merchant privacy export and the purchase
 * lists run on the purchase pool, which already has this limit, and the worker does privacy and uninstall erasure.
 * Lock waits count towards the statement limit, so a write waiting behind the shop lock gives up after 10 s.
 */
export const WEB_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5000,
  query_timeout: 10000,
  statement_timeout: 10000,
} as const satisfies PoolConfig;
