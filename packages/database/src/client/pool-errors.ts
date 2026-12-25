import type { Pool } from 'pg';

/** An unlistened pg `error` event (a connection the server ended, as on a restart) ends the process. pg has
 * already discarded the client, so only report it: no retry, no exit. */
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
