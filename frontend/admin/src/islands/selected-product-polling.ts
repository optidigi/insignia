/** A slow read notices other sessions' changes. The server reuses an installation observation for 30 s and renews
 * one aged 20 s or more in the background; 25 s polls between those. */
export const IDLE_POLL_MS = 25_000;
