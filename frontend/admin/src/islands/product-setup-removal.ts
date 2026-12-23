/** Removes the setups of products one after another. Customization that is live is taken off first, with the same
 * request and recovery as the editor's Take off customization; the server refuses to remove a setup before that. */

import { authenticatedJson, isShopifyBusy, isUnansweredRequest } from '../shared/admin-request.ts';
import { sessionStore } from '../shared/browser-storage.ts';
import { type ConfigRejection, configRejectionFrom } from '../shared/config-rejection.ts';
import { productNumber } from '../shared/product-number.ts';
import {
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationStopped,
} from './publication-state.ts';
import { createSelectedProductClient } from './selected-product-client.ts';

export type SetupToRemove = {
  id: string;
  title: string;
  /** The merchant was told that this product is live. Without that, customization is never taken off. */
  live: boolean;
};
export type RemovalProblem =
  /** Nothing was changed. */
  | 'failed'
  | 'busy'
  | 'publishing'
  | 'notStarted'
  /** The product is as it was: published, with its setup. */
  | 'stillLive'
  /** Taking customization off has not finished; the setup is kept. */
  | 'stopped'
  | 'unfinished'
  /** Customization is off; the setup is kept. */
  | 'kept';
type Problem = { problem: RemovalProblem; rejection?: ConfigRejection };
export type SetupNotRemoved = Problem & { product: SetupToRemove };
export type RemovalProgress = { index: number; takingOff: boolean };

const POLL_MS = 3_000;
const TAKE_OFF_LIMIT_MS = 5 * 60_000;

/** Null once customization is off and the product is back in the store. */
async function takeOff(productId: string, signal: AbortSignal, started: () => void): Promise<Problem | null> {
  let denied = false;
  const client = createSelectedProductClient({
    productId,
    storage: sessionStore(),
    onDenied: () => {
      denied = true;
    },
  });
  const deadline = Date.now() + TAKE_OFF_LIMIT_MS;
  let asked = false;
  let view: Awaited<ReturnType<typeof client.peek>> = await client.load();
  for (;;) {
    let wait = true;
    if (view) {
      const publication = view.config?.publication;
      const blocked = !!publication && isMerchantPublicationOperatorBlocked(publication.state);
      const open = blocked || (!!publication && isMerchantPublicationContinuing(publication.state));
      if (!open && !publication?.inEffect) return null;
      if (open && !publication?.takingOff) return { problem: 'publishing' };
      if (blocked) return { problem: 'unfinished' };
      if (!open && asked) return { problem: 'stillLive' };
      if (signal.aborted) return { problem: asked ? 'stopped' : 'notStarted' };
      // One that already runs, from another tab or an earlier try, is followed instead.
      asked = true;
      started();
      wait = open;
      try {
        if (!open) await client.takeOff();
        else if (isMerchantPublicationStopped(publication!) && client.adoptObservation(view))
          await client.continueStopped();
      } catch (error) {
        // After any other failure the next read shows what became of it.
        const rejection = configRejectionFrom(error);
        if (rejection) return { problem: open ? 'unfinished' : 'stillLive', rejection };
      }
    }
    if (denied || Date.now() > deadline) return { problem: 'unfinished' };
    if (wait) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    view = await client.peek().catch(() => null);
  }
}

/** False when the server refused, because the product is live or still being published. */
async function remove(productId: string): Promise<boolean> {
  const key = crypto.randomUUID();
  const send = () =>
    authenticatedJson(
      `/api/admin/products/${productNumber(productId)}/config`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ action: 'remove' }),
      },
      true,
    );
  try {
    // The same key again: a removal whose answer was lost is not done twice.
    await send().catch((error: unknown) => (isUnansweredRequest(error) ? send() : Promise.reject(error)));
    return true;
  } catch (error) {
    if (!isShopifyBusy(error) && error && typeof error === 'object' && 'status' in error && error.status === 409)
      return false;
    throw error;
  }
}

async function removeOne(product: SetupToRemove, signal: AbortSignal, takingOff: () => void): Promise<Problem | null> {
  if (signal.aborted) return { problem: 'notStarted' };
  let off = false;
  try {
    if (product.live) {
      let started = false;
      // Stopping doesn't wait for a take-off the server is already doing.
      const stopped = new Promise<Problem>((resolve) =>
        signal.addEventListener('abort', () => resolve({ problem: started ? 'stopped' : 'notStarted' }), {
          once: true,
        }),
      );
      const problem = await Promise.race([
        takeOff(product.id, signal, () => {
          started = true;
          takingOff();
        }),
        stopped,
      ]);
      if (problem) return problem;
      off = true;
    }
    return (await remove(product.id)) ? null : { problem: 'publishing' };
  } catch (error) {
    return { problem: off ? 'kept' : isShopifyBusy(error) ? 'busy' : 'failed' };
  }
}

/** Resolves with the products whose setup was not removed, and why; one of them doesn't stop the others. Aborting
 * starts nothing new. */
export async function removeSetups(
  products: readonly SetupToRemove[],
  signal: AbortSignal,
  onProgress: (progress: RemovalProgress) => void,
): Promise<SetupNotRemoved[]> {
  const notRemoved: SetupNotRemoved[] = [];
  for (const [index, product] of products.entries()) {
    if (!signal.aborted) onProgress({ index, takingOff: false });
    const problem = await removeOne(product, signal, () => onProgress({ index, takingOff: true }));
    if (problem) notRemoved.push({ product, ...problem });
  }
  return notRemoved;
}
