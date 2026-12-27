import type { KeyScope, SigningKeyRing } from '../../../application/src/keys/crypto.js';
import { openSigningSeed } from '../../../application/src/keys/crypto.js';
import type { PgSigningKeyRepository } from '../../src/repositories/signing-keys.js';

export async function storedSeed(
  store: PgSigningKeyRepository,
  ring: SigningKeyRing,
  scope: KeyScope,
  keyId: number,
): Promise<Buffer> {
  const key = (await store.list(scope)).find((candidate) => candidate.id === keyId);
  return openSigningSeed(ring, scope, keyId, key?.privateEnvelope);
}
