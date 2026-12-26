import type { PoolConfig } from 'pg';

/**
 * A publication holds the shop lock while calling Shopify, up to about 32 s, and lock waits count
 * toward `statement_timeout`, so 45 s. `query_timeout` only catches network stalls.
 */
export const WEB_LOCKING_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5000,
  query_timeout: 50000,
  statement_timeout: 45000,
} as const satisfies PoolConfig;

/**
 * A webhook handoff holds an idle transaction while it waits here. A server-side cancel proves the
 * send wrote no job.
 */
export const WEB_QUEUE_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5000,
  query_timeout: 12000,
  statement_timeout: 10000,
} as const satisfies PoolConfig;
