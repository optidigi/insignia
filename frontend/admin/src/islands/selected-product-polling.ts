/** Nothing is pending, but another session can still save, publish or change the product, shop or permissions; a
 * slow read notices that (and a lost session) without hammering the API.
 *
 * #964: the server reuses an installation observation for 30 s and renews one reused at 20 s or older in the
 * background (`ADMIN_INSTALLATION_REUSE_MS`, `ADMIN_INSTALLATION_REFRESH_AHEAD_MS`, apps/web/src/server/admin/auth.ts).
 * A poll in the middle of that window, with room for timer delay and request latency on either side, is answered
 * from the reused observation and renews it, so an idle editor never waits for an installation read. At 30 s the
 * poll landed on the reuse limit and every other one re-read the installation inline. */
export const IDLE_POLL_MS = 25_000;
