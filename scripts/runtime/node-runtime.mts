/** The exact Node runtime that host-side packaging and image qualification run on and expect in
 * built images. It must equal `.node-version`; `scripts/ci/node-runtime-pins.test.mts` enforces that
 * and that no other source file carries its own copy. Self-contained packaged entrypoints that cannot
 * import this module (the verifier artifact, the inspector start script) declare one named constant. */
export const PINNED_NODE_VERSION = 'v26.15.0';
