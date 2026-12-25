/** The Function build the current source must reproduce with rust-toolchain.toml; `pnpm check:rust` (CI Functions suite)
 * fails when the rebuilt Wasm differs. Change it only with a reviewed new build. This one no longer asks Shopify for the
 * Market and refuses a line without a signed base price. No app version runs it yet, so no release profile names it. */
export const CURRENT_FUNCTION_BUILD = {
  /** Its extensions' `api_version`. */
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'ea82c73f6d7471e7f509774786e06ce5eda11b6448ea3a8d6fdf77070e6e9471',
    wasmSha256: '2143c6f891fb4894aa995192a958c8fd1e8f1c90cb57cf596de692668ea5a076',
  },
  validation: {
    inputQuerySha256: 'ea207f0d01972648defc43053150516e455a46653f1f5df005c9821f6baf7c74',
    wasmSha256: 'c389d755c9206d3e36e04af370140ad5739174a2fb79159aa2bb8c0d949fc934',
  },
};
