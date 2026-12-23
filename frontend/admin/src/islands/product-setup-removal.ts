/** Removes the setups of products one after another. Customization that is live is taken off first, with the same
 * request and recovery as the editor's Take off customization; the server refuses to remove a setup before that. */

import { authenticatedJson, isShopifyBusy, isUnansweredRequest } from '../shared/admin-request.ts';
import type { ConfigView } from '../shared/admin-view.ts';
import { memoryStorage } from '../shared/browser-storage.ts';
import { type ConfigRejection, configRejectionFrom, SETUP_CHANGED } from '../shared/config-rejection.ts';
import { productNumber } from '../shared/product-number.ts';
import {
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationStopped,
} from './publication-state.ts';
import { createSelectedProductClient } from './selected-product-client.ts';
import { isBlankSetup } from './selected-product-view.ts';

export type SetupToRemove = {
  id: string;
  title: string;
  /** The saved draft the merchant saw; another one is not removed. */
  draftVersion: string;
  /** The merchant was told that this product is live. Without that, customization is never taken off. */
  live: boolean;
};
export type RemovalProblem =
  /** Nothing was changed. */
  | 'failed'
  | 'busy'
  | 'publishing'
  | 'notStarted'
  /** Someone saved the setup since; with `off`, customization was taken off before that showed. */
  | 'changed'
  /** The product is as it was: published, with its setup. */
  | 'stillLive'
  /** Taking customization off has not finished; the setup is kept. */
  | 'stopped'
  | 'unfinished'
  /** Customization is off; the setup is kept. */
  | 'kept';
type Problem = { problem: RemovalProblem; rejection?: ConfigRejection; off?: boolean };
export type SetupNotRemoved = Problem & { product: SetupToRemove };
export type RemovalProgress = { index: number; takingOff: boolean };

const POLL_MS = 3_000;
const TAKE_OFF_LIMIT_MS = 5 * 60_000;
/** The server works on one request for at most this long, so an unanswered one can still take effect until then. */
const UNANSWERED_MS = 60_000;
/** Failed reads in a row after the limit: a computer that just woke up is not online at once. */
const LAST_READS = 6;

const isGone = ({ config }: Pick<ConfigView, 'config'>) =>
  !config || (isBlankSetup(config.draft) && !config.publication.inEffect);

/** Null once customization is off and the product is back in the store. */
async function takeOff(product: SetupToRemove, signal: AbortSignal, started: () => void): Promise<Problem | null> {
  let denied = false;
  const client = createSelectedProductClient({
    productId: product.id,
    // A save the editor in this tab still has to settle is not part of this.
    storage: memoryStorage(),
    onDenied: () => {
      denied = true;
    },
  });
  const deadline = Date.now() + TAKE_OFF_LIMIT_MS;
  let asked = false;
  let unansweredUntil = 0;
  let last = false;
  let misses = 0;
  let view: Awaited<ReturnType<typeof client.peek>> = await client.load();
  // One that someone else already removed is not changed but gone, and `remove` says so.
  if (view.config && view.config.draftVersion !== product.draftVersion && !isGone(view)) return { problem: 'changed' };
  for (;;) {
    let wait = true;
    if (view) {
      const publication = view.config?.publication;
      const blocked = !!publication && isMerchantPublicationOperatorBlocked(publication.state);
      const open = blocked || (!!publication && isMerchantPublicationContinuing(publication.state));
      if (!open && !publication?.inEffect) return null;
      if (open && !publication?.takingOff) return { problem: 'publishing' };
      if (blocked || (open && last)) return { problem: 'unfinished' };
      if (signal.aborted) return { problem: asked ? 'stopped' : 'notStarted' };
      if (!open && asked) {
        if (last || Date.now() > unansweredUntil) return { problem: 'stillLive' };
      } else {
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
          if (isUnansweredRequest(error)) unansweredUntil = Date.now() + UNANSWERED_MS;
        }
      }
    }
    if (denied || (last && misses >= LAST_READS)) return { problem: 'unfinished' };
    if (wait) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    // Past the limit, also after the computer slept, one more read says how it ended.
    last = Date.now() > deadline;
    view = await client.peek().catch(() => null);
    misses = view ? 0 : misses + 1;
  }
}

/** Null when the setup is gone; otherwise the server refused and changed nothing. Stopping ends the waiting for a busy
 * Shopify, so nothing is removed after it that wasn't already asked for. */
async function remove(
  { id, draftVersion }: SetupToRemove,
  signal: AbortSignal,
): Promise<'publishing' | 'changed' | null> {
  const path = `/api/admin/products/${productNumber(id)}/config`;
  const key = crypto.randomUUID();
  const send = () =>
    authenticatedJson(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ action: 'remove', draftVersion }),
      },
      true,
      undefined,
      signal,
    );
  let unanswered = false;
  try {
    // The same key again: a removal whose answer was lost is not done twice.
    await send().catch((error: unknown) => {
      unanswered = isUnansweredRequest(error);
      return unanswered ? send() : Promise.reject(error);
    });
    return null;
  } catch (error) {
    const refused =
      !isShopifyBusy(error) && error && typeof error === 'object' && 'status' in error && error.status === 409;
    const changed = refused && 'code' in error && error.code === SETUP_CHANGED;
    // The setup may be gone: by a removal whose answer was lost, or by someone else.
    if ((unanswered || changed) && isGone(await authenticatedJson<ConfigView>(path))) return null;
    if (refused) return changed ? 'changed' : 'publishing';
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
        takeOff(product, signal, () => {
          started = true;
          takingOff();
        }),
        stopped,
      ]);
      if (problem) return problem;
      off = true;
    }
    const refused = await remove(product, signal);
    return refused && { problem: refused, off };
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
