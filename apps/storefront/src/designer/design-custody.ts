import {
  BuyerDesignRestorationSchema,
  BuyerDesignResultSchema,
  type BuyerDesiredGroup,
  type BuyerDraftGroup,
} from '@insignia/contracts';
import { advisoryFingerprint } from '../buyer.ts';
import { desiredGroupKey } from './group-key.ts';

type Api = {
  private<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal, method?: 'POST' | 'PUT'): Promise<T>;
};
type SharedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
/**
 * Storage hints never give ownership: restore reads the server. The unsalted cart hash reveals
 * nothing beyond /cart.js. File names never leave the browser.
 */
export function createSelectedDesignCustody(input: {
  api: Api;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  namespace: string;
  shared?: SharedStorage;
  session?: () => string | undefined;
}) {
  // CAS metadata, never ownership or purchase authority.
  const known = new Map<string, ReturnType<typeof BuyerDesignResultSchema.parse>>();
  // Sent but never acknowledged: the server may still have applied them.
  const unacknowledged = new Map<string, Set<string>>();
  const hints = new Map<string, Set<string>>();
  const saving = new Map<string, Promise<void>>();
  const sendNow = new Map<string, () => void>();
  // The version the newest unanswered save makes.
  const newest = new Map<string, number>();
  const sending = new Map<string, number>();
  let saves = 0;
  const key = async (group: BuyerDesiredGroup) =>
    `insignia:selected-design:v1:${input.namespace}:${await advisoryFingerprint(desiredGroupKey(group, false, false))}`;
  // A cart that no longer matches was edited natively since, so its quantities are the buyer's
  // latest choice.
  const baseKey = (id: string) => `insignia:selected-design-cart:v1:${input.namespace}:${id}`;
  const fileNames = new Map<string, string>();
  const namesKey = (id: string) => `insignia:selected-design-files:v1:${input.namespace}:${id}`;
  const shared = input.shared;
  // Shared storage can be full or blocked.
  const attempt = (write: () => void) => {
    try {
      write();
    } catch {
      /* The draft itself is saved on the server. */
    }
  };
  // One per product and App Proxy mount; locale prefixes share it.
  const latestPrefix = `insignia:selected-design-latest:v1:${input.namespace.slice(input.namespace.lastIndexOf('/apps/'))}:`;
  const latestKey = (productId: string) => `${latestPrefix}${productId}`;
  function pointed(value: string | null, session?: string) {
    try {
      const parsed: unknown = JSON.parse(value ?? 'null');
      return parsed &&
        typeof parsed === 'object' &&
        (session === undefined || ('session' in parsed && parsed.session === session)) &&
        'id' in parsed &&
        typeof parsed.id === 'string'
        ? parsed.id
        : undefined;
    } catch {
      return undefined;
    }
  }
  const current = (value: string | null, session: string | undefined) =>
    session ? pointed(value, session) : undefined;
  /** Also removes other sessions' pointers and file names, so products never reopened keep none. */
  function latestId(productId: string) {
    if (!shared) return undefined;
    const session = input.session?.();
    attempt(() => {
      const stale: string[] = [];
      for (let index = 0; index < shared.length; index++) {
        const key = shared.key(index);
        if (key?.startsWith(latestPrefix) && !current(shared.getItem(key), session)) stale.push(key);
      }
      for (const key of stale) {
        const id = pointed(shared.getItem(key));
        if (id) forgetNames(id);
        shared.removeItem(key);
      }
    });
    try {
      return current(shared.getItem(latestKey(productId)), session);
    } catch {
      return undefined;
    }
  }
  function forgetNames(id: string) {
    attempt(() => {
      if (input.storage.getItem(namesKey(id))) input.storage.setItem(namesKey(id), '');
    });
  }
  function keepNames(id: string, group: BuyerDraftGroup) {
    const names = group.design.placements.flatMap(({ artwork }) => {
      if (artwork.kind !== 'revision') return [];
      const name = fileNames.get(artwork.revisionId);
      return name ? [[artwork.revisionId, name]] : [];
    });
    if (names.length) attempt(() => input.storage.setItem(namesKey(id), JSON.stringify(names)));
    else forgetNames(id);
  }
  function readNames(id: string) {
    attempt(() => {
      for (const [revisionId, name] of JSON.parse(input.storage.getItem(namesKey(id)) || '[]'))
        fileNames.set(revisionId, String(name));
    });
  }
  function forgetLatest(productId: string, id: string) {
    forgetNames(id);
    if (shared && latestId(productId) === id) attempt(() => shared.removeItem(latestKey(productId)));
  }
  const quantities = (group: BuyerDesiredGroup) =>
    advisoryFingerprint(
      JSON.stringify(
        group.variants
          .map((variant) => [variant.variantId, variant.quantity] as const)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ),
    );
  async function read(id: string, signal?: AbortSignal) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return null;
    try {
      const saved = BuyerDesignRestorationSchema.parse(await input.api.private(`designs/${id}/restore`, {}, signal));
      known.set(id, saved);
      readNames(id);
      return saved;
    } catch (error) {
      known.delete(id);
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
        forgetNames(id);
        return null;
      }
      throw error;
    }
  }
  return {
    fileNames,
    async forget(id: string, group: BuyerDesiredGroup) {
      for (const pointer of new Set([await key(group), ...(hints.get(id) ?? [])]))
        if (input.storage.getItem(pointer) === id) input.storage.setItem(pointer, '');
      hints.delete(id);
      if (input.storage.getItem(baseKey(id))) input.storage.setItem(baseKey(id), '');
      forgetLatest(group.productId, id);
    },
    async rebase(id: string, cart: BuyerDesiredGroup) {
      input.storage.setItem(baseKey(id), await quantities(cart));
    },
    hasLatest: (productId: string) => latestId(productId) !== undefined,
    async latest(productId: string, signal?: AbortSignal) {
      const id = latestId(productId);
      if (!id) return null;
      const saved = await read(id, signal);
      if (!saved || saved.value.productId !== productId) {
        forgetLatest(productId, id);
        return null;
      }
      return saved;
    },
    forgetLatest,
    async restore(group: BuyerDesiredGroup, signal?: AbortSignal, onHint?: (id: string) => void) {
      const pointer = await key(group);
      const id = input.storage.getItem(pointer);
      if (!id) return null;
      // Advisory only: it neither establishes ownership nor authorizes deleting server data.
      onHint?.(id);
      const saved = await read(id, signal);
      if (!saved) {
        // Left by a save that never arrived: the next draft of this cart line needs its place.
        attempt(() => input.storage.setItem(pointer, ''));
        return null;
      }
      // Only the current quantities are compared, so a cart changed back to the draft's basis lets
      // the draft win again. That is intended.
      const base = input.storage.getItem(baseKey(id));
      return { ...saved, cartQuantitiesChanged: !!base && base !== (await quantities(group)) };
    },
    /**
     * Saves of one draft run one after another, so an autosave and a Review never race each
     * other's CAS version.
     */
    save(
      id: string,
      group: BuyerDraftGroup,
      original: BuyerDesiredGroup | undefined,
      signal?: AbortSignal,
      options: { onlyChanges?: boolean } = {},
    ) {
      const number = ++saves;
      const turn = new Promise<void>((send) => {
        sendNow.set(id, send);
        void (saving.get(id) ?? Promise.resolve()).then(send);
      });
      const run = turn.then(() => {
        // It was never sent, so the acknowledged version stays known.
        signal?.throwIfAborted();
        // A newer save went first (`flush`): this one would put older contents back.
        if ((newest.get(id) ?? 0) > number) return;
        const saved = known.get(id);
        if (options.onlyChanges && saved && !sending.has(id) && desiredGroupKey(saved.value) === desiredGroupKey(group))
          return;
        newest.set(id, number);
        return write(id, group, original, number, signal);
      });
      const settled = run.then(
        () => {},
        () => {},
      );
      saving.set(id, settled);
      void settled.then(() => {
        if (saving.get(id) !== settled) return;
        saving.delete(id);
        sendNow.delete(id);
      });
      return run;
    },
    flush() {
      for (const send of sendNow.values()) send();
    },
  };
  async function write(
    id: string,
    group: BuyerDraftGroup,
    original: BuyerDesiredGroup | undefined,
    number: number,
    signal?: AbortSignal,
  ) {
    // Unknown UUIDs can only create with CAS0; they never overwrite a row.
    const saved = known.get(id);
    const previousValue = saved?.value;
    const wanted = desiredGroupKey(group);
    // Sent beside an unanswered write, this one follows the version that write makes.
    let expectedVersion = sending.get(id) ?? saved?.version ?? 0;
    const changed = sending.has(id) || !saved || desiredGroupKey(saved.value) !== wanted;
    const version = expectedVersion + 1;
    if (changed) sending.set(id, version);
    let replaced = false;
    try {
      // The page may be gone before the answer, so until then only empty hints are filled: a failed
      // save must not hide another design.
      const remember = await hintsOf();
      remember(false);
      while (changed) {
        try {
          const acknowledged = BuyerDesignResultSchema.parse(
            await input.api.private(`designs/${id}`, { expectedVersion, group }, signal, 'PUT'),
          );
          if ((known.get(id)?.version ?? 0) < acknowledged.version) known.set(id, acknowledged);
          unacknowledged.delete(id);
          break;
        } catch (error) {
          known.delete(id);
          const sent = unacknowledged.get(id) ?? new Set<string>();
          // A cancelled write may never have reached the server.
          if (previousValue) sent.add(desiredGroupKey(previousValue));
          unacknowledged.set(id, sent.add(wanted));
          if (signal?.aborted) throw error;
          const observed = await read(id, signal);
          if (observed && desiredGroupKey(observed.value) === wanted) {
            unacknowledged.delete(id);
            break;
          }
          // The draft holds an earlier write of this tab that was never answered: replace it once.
          // At the version just sent, repeating cannot help.
          if (
            replaced ||
            newest.get(id) !== number ||
            !observed ||
            observed.version === expectedVersion ||
            !sent.has(desiredGroupKey(observed.value))
          )
            throw error;
          expectedVersion = observed.version;
          replaced = true;
        }
      }
      // The first write may have started the session that the latest pointer needs.
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      remember(true);
    } finally {
      if (sending.get(id) === version) sending.delete(id);
    }

    async function hintsOf() {
      const pointer = await key(group);
      const originalPointer = original ? await key(original) : undefined;
      const base = original ? await quantities(original) : '';
      const previous = previousValue ? await key(previousValue) : undefined;
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const pointers = [pointer, ...(originalPointer ? [originalPointer] : [])];
      return (answered: boolean) => {
        const earlier = [...(hints.get(id) ?? []), ...(previous ? [previous] : [])];
        if (!answered) {
          hints.set(id, new Set([...earlier, ...pointers]));
          attempt(() => {
            for (const hint of pointers) if (!input.storage.getItem(hint)) input.storage.setItem(hint, id);
            if (!input.storage.getItem(baseKey(id))) input.storage.setItem(baseKey(id), base);
          });
          keepNames(id, group);
        } else if (newest.get(id) === number) {
          hints.set(id, new Set(pointers));
          attempt(() => {
            for (const hint of earlier)
              if (!pointers.includes(hint) && input.storage.getItem(hint) === id) input.storage.setItem(hint, '');
            for (const hint of pointers) input.storage.setItem(hint, id);
            input.storage.setItem(baseKey(id), base);
          });
        }
        rememberLatest(answered);
      };
    }
    function rememberLatest(answered: boolean) {
      const session = input.session?.();
      if (!original && shared && session && (answered || !latestId(group.productId)))
        attempt(() => shared.setItem(latestKey(group.productId), JSON.stringify({ session, id })));
    }
  }
}
