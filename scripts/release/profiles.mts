/** `pnpm check:rust` fails when the rebuilt Wasm differs: change only with a reviewed build. */
export const CURRENT_FUNCTION_BUILD = {
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: '184dc3b7a97710870e8ef997e3081d9ea4c87e53ef072b01dc95b821d8d5637b',
    wasmSha256: 'c7139e3d90e303621fd743a2656493d197b524ad846252c4cbf91e2d1e353d52',
  },
  validation: {
    inputQuerySha256: '97c24e927f28dd71985958d52c834c23745c2ad30d4915eb213ee7a723b7e475',
    wasmSha256: 'e40e405a57024695592677e3ff5f8ba00f52cd5835fb70d2beb220ad7fbe0bfc',
  },
};
