/** `pnpm check:rust` fails when the rebuilt Wasm differs: change only with a reviewed build. */
export const CURRENT_FUNCTION_BUILD = {
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: '184dc3b7a97710870e8ef997e3081d9ea4c87e53ef072b01dc95b821d8d5637b',
    wasmSha256: '2dced95f8c0f3afa2e693e2d927b58e354590e54f0af9d11c93c6286bd266244',
  },
  validation: {
    inputQuerySha256: '97c24e927f28dd71985958d52c834c23745c2ad30d4915eb213ee7a723b7e475',
    wasmSha256: 'daa89541aa4672f79774c5b251edcbd26e2d17b47325b0796362b397c9a6833b',
  },
};
