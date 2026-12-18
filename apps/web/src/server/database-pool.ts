import type { PoolConfig } from 'pg';

/**
 * Time limits for the web's runtime (webhook ingress, artwork, customer artwork, metrics) and admin pools.
 *
 * A request waits at most 5 s for a connection, so an exhausted pool or unreachable database fails the request with
 * the route's own 503 instead of holding it.
 *
 * The statement limit is longer than the buyer, purchase and notification pools' 10 s because both pools wait on
 * the shop lock while a publication holds it. Publication `advance()`
 * (packages/database/src/repositories/production-publication.ts) takes `FOR UPDATE OF s, i, c` and, while holding it,
 * reads the product's metafields, writes them and reads them back from Shopify, each call bounded at about 8 s: up
 * to roughly 24–32 s. Lock waits count towards `statement_timeout`, so a draft save, preview verification, another
 * product's publish, merchant artwork creation or the uninstall scope snapshot waiting behind it must still succeed
 * late rather than fail. 45 s clears that worst case and still bounds a stalled database.
 *
 * The server's `statement_timeout` (45 s) fires first and cancels the statement cleanly with SQLSTATE 57014. The
 * client's `query_timeout` (50 s) is a little longer and only catches a network stall where the server's
 * cancellation never arrives ("Query read timeout").
 */
export const WEB_LOCKING_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5000,
  query_timeout: 50000,
  statement_timeout: 45000,
} as const satisfies PoolConfig;

/**
 * Time limits for the web's pg-boss pool. A webhook handoff holds a runtime-pool transaction and the receipt's row
 * lock while it waits on this pool, and that idle transaction is outside the runtime pool's own statement limit.
 * The web runs only single-row queue statements and no pg-boss maintenance, so it uses the 10 s of the other
 * short-statement pools; the server cancels first, which proves that a cancelled send wrote no job.
 */
export const WEB_QUEUE_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5000,
  query_timeout: 12000,
  statement_timeout: 10000,
} as const satisfies PoolConfig;
