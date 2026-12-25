/**
 * The image limits the inspector enforces, also inside its sandbox, where only this folder is mounted.
 * `apps/web/test/artwork/limits.test.mts` compares them with the limits browsers show.
 */
export const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_EDGE = 12_000;
export const MAX_PIXELS = 50_000_000;
