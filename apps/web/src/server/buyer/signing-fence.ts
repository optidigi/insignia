import { AsyncLocalStorage } from 'node:async_hooks';

const signingFence = new AsyncLocalStorage<true>();

/**
 * Runs while the store holds the shop-row lock: only stored facts, freshness and the signer RPC
 * may run (spec §8.4).
 */
export function runSigningFence<T>(run: () => Promise<T>): Promise<T> {
  return signingFence.run(true, run);
}

export function assertOutsideSigningFence(operation: string): void {
  if (signingFence.getStore()) throw new Error(`${operation} is not allowed inside the signing fence`);
}

/**
 * An in-fence call must neither start a read that outside buyers would join, nor join or reuse
 * one.
 */
export function fenceGuarded<A extends unknown[], R>(
  operation: string,
  read: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    assertOutsideSigningFence(operation);
    return read(...args);
  };
}

export function fenceGuardedFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return async (target, options) => {
    assertOutsideSigningFence('Provider request');
    return fetchImpl(target, options);
  };
}
