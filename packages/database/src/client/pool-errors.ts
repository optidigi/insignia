import type { Pool } from 'pg';

/**
 * pg reports a connection the server ended (57P01 while Postgres restarts) as an `error` event: on the pool for an idle
 * client, and on the client itself while it is checked out, even after its running query has already failed. An
 * `error` event with no listener throws, which ends the process (#920). pg has discarded that client by then and the
 * pool opens a new one on the next checkout, so the error is only reported: no retry and no exit. A query on the lost
 * connection still fails to its own caller, and a lasting outage is left to the caller (the worker's queue-fault
 * supervision, or a web request's own failure). Each lost client is reported once.
 */
export function reportPoolClientErrors(pool: Pool, report: (error: unknown) => void): Pool {
  const reported = new WeakSet<object>();
  const reportOnce = (client: object, error: unknown) => {
    if (reported.has(client)) return;
    reported.add(client);
    report(error);
  };
  pool.on('error', (error, client) => reportOnce(client, error));
  // pg-pool removes its own idle listener while a client is checked out; this one stays for the client's lifetime.
  pool.on('connect', (client) => client.on('error', (error) => reportOnce(client, error)));
  return pool;
}
