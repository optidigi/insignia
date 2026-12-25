import { keptLabel, withLabel } from './cart-label.ts';
import { isCustomized, LABEL, LINE, PREFIX_CHARS } from './cart-line.ts';

/** Ajax is a non-transactional transport; only Shopify Functions authorize purchase. */
export type CartBucket = { variantId: string; quantity: number; properties: Record<string, string> };
export type CartProperty = string | boolean | number | null;
export type CartLine = Omit<CartBucket, 'properties'> & {
  properties: Record<string, CartProperty>;
  key: string;
  sellingPlan: string | null;
};
export type CartSnapshot = {
  items: CartLine[];
  customized: CartLine[];
  ordinary: CartLine[];
  currency: string;
  attributes: Record<string, string>;
  fingerprint: string;
  /**
   * Presentation only: kept apart from the lines, which are compared and sent to the server as
   * they are.
   */
  shown: ReadonlyMap<string, { title?: string; unitPrice?: number; label?: string }>;
};
export type CartApplication = {
  status: 'applied' | 'review_required';
  cart: CartSnapshot | null;
  recovery?: 'late_effects_possible';
  /** `rejected`: a 4xx refusal, with the cart back at its starting customized lines. */
  reason?: 'cart_changed' | 'mutation_unresolved' | 'vector_mismatch' | 'cart_unavailable' | 'busy' | 'rejected';
  /** 422 is Shopify's stock or limit refusal. */
  refusal?: number;
  /**
   * Compensation undid a partial write, so Shopify's words would misdescribe the cart and `detail`
   * is withheld.
   */
  undone?: 'stock' | 'unconfirmed';
  detail?: string;
};
const prefixOf = (carrier: unknown) => (typeof carrier === 'string' ? carrier.slice(0, PREFIX_CHARS) : '');
const stableProperties = <T>(properties: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(properties).sort(([a], [b]) => a.localeCompare(b)));
function variantId(value: unknown): string {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0))
    throw new Error('Invalid cart variant');
  const id = String(value).replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  if (!/^[1-9][0-9]{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n) throw new Error('Invalid cart variant');
  return id;
}
function properties(value: unknown): Record<string, string> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cart properties');
  const entries = Object.entries(value);
  if (
    entries.length > 64 ||
    entries.some(([key, val]) => typeof val !== 'string' || key.length > 256 || val.length > 16384)
  )
    throw new Error('Invalid cart properties');
  return stableProperties(Object.fromEntries(entries));
}
/** Drops the readable label, which nothing may refuse, compare or send to the server. */
function cartProperties(value: unknown): Record<string, CartProperty> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cart properties');
  const entries = Object.entries(value).filter(([key]) => key !== LABEL);
  if (
    entries.length > 64 ||
    entries.some(
      ([key, val]) =>
        key.length > 256 ||
        (typeof val === 'string'
          ? val.length > 16384
          : val !== null && typeof val !== 'boolean' && !(typeof val === 'number' && Number.isFinite(val))),
    )
  )
    throw new Error('Invalid cart properties');
  return stableProperties(Object.fromEntries(entries)) as Record<string, CartProperty>;
}
/**
 * Without keys, identical lines are summed: checkout and discounts split one line into several
 * (CART-LINE-V3.md).
 */
function normalized(lines: readonly (CartLine | CartBucket)[], keys = false): string {
  const merged = new Map<
    string,
    { variantId: string; quantity: number; properties: object; sellingPlan: string | null }
  >();
  const result: object[] = [];
  for (const line of lines) {
    const entry = {
      variantId: variantId(line.variantId),
      quantity: line.quantity,
      properties: stableProperties(line.properties),
      sellingPlan: 'sellingPlan' in line ? line.sellingPlan : null,
    };
    if (keys && 'key' in line) {
      result.push({ ...entry, key: line.key });
      continue;
    }
    const identity = JSON.stringify([entry.variantId, entry.sellingPlan, entry.properties]);
    const same = merged.get(identity);
    if (same) same.quantity += entry.quantity;
    else {
      merged.set(identity, entry);
      result.push(entry);
    }
  }
  return JSON.stringify(result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}
function snapshot(value: unknown): CartSnapshot {
  if (
    !value ||
    typeof value !== 'object' ||
    !('items' in value) ||
    !Array.isArray(value.items) ||
    value.items.length > 500
  )
    throw new Error('Invalid cart');
  // A write's answer still lists a removed line with quantity 0; `cart.js` does not.
  const lines = value.items.filter((item) => item?.quantity !== 0);
  const items: CartLine[] = lines.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.key !== 'string' ||
      !item.key ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0
    )
      throw new Error('Invalid cart line');
    const plan = item.selling_plan_allocation?.selling_plan?.id;
    return {
      key: item.key,
      variantId: variantId(item.variant_id ?? item.id),
      quantity: item.quantity,
      properties: cartProperties(item.properties),
      sellingPlan: plan == null ? null : variantId(plan),
    };
  });
  if (new Set(items.map((item) => item.key)).size !== items.length) throw new Error('Duplicate cart key');
  const shown = new Map(
    lines.map((item) => {
      const label = keptLabel(item.properties?.[LABEL]);
      return [
        item.key as string,
        {
          ...(typeof item.product_title === 'string' && item.product_title ? { title: item.product_title } : {}),
          ...(typeof item.original_price === 'number' ? { unitPrice: item.original_price } : {}),
          ...(label ? { label } : {}),
        },
      ] as const;
    }),
  );
  const currency = 'currency' in value && typeof value.currency === 'string' ? value.currency : '';
  const attributes = properties('attributes' in value ? value.attributes : {});
  return {
    items,
    customized: items.filter(isCustomized),
    ordinary: items.filter((item) => !isCustomized(item)),
    currency,
    attributes,
    fingerprint: JSON.stringify([currency, normalized(items, true), attributes]),
    shown,
  };
}
/** A signed set whose unanswered write might still land; `at` is epoch milliseconds. */
export type CartTombstone = { set: string; at: number };
export type CartMutationIntent = {
  version: 2;
  phase: 'pending' | 'abandoned';
  /** A cart back at this digest is no proof that the write will not still land. */
  before: string;
  goal: string;
  quote: string;
  abandoned: CartTombstone[];
};
const TOMBSTONES = 4;
/**
 * A signed line is never valid after D+2 (CART-LINE-V3), so after three days its set can't be
 * admitted anywhere.
 */
const TOMBSTONE_LIFETIME_MS = 3 * 86_400_000;
/** SHA-256 of the empty string: a legacy uncertainty without a carrier identity. */
const LEGACY_SET = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const isDigest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
/**
 * A version-1 entry's undated tombstones count from `now`, so a caller that persists the result
 * lets them expire.
 */
export function parseCartMutationIntent(value: unknown, now = Date.now()): CartMutationIntent | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cart recovery state');
  const input = value as Omit<CartMutationIntent, 'version' | 'abandoned'> & { version: unknown; abandoned: unknown };
  const abandoned: unknown[] = Array.isArray(input.abandoned) ? input.abandoned : [];
  const entries =
    input.version === 1
      ? abandoned.map((set) => ({ set, at: now }))
      : abandoned.map((entry) =>
          entry && typeof entry === 'object' && Object.keys(entry).sort().join(',') === 'at,set'
            ? (entry as { set: unknown; at: unknown })
            : { set: null, at: null },
        );
  if (
    Object.keys(input).sort().join(',') !== 'abandoned,before,goal,phase,quote,version' ||
    (input.version !== 1 && input.version !== 2) ||
    !['pending', 'abandoned'].includes(input.phase) ||
    ![input.before, input.goal, input.quote].every(isDigest) ||
    !Array.isArray(input.abandoned) ||
    entries.length > TOMBSTONES ||
    entries.some((entry) => !isDigest(entry.set) || !Number.isSafeInteger(entry.at) || Number(entry.at) < 0) ||
    new Set(entries.map((entry) => entry.set)).size !== entries.length
  )
    throw new Error('Invalid cart recovery state');
  return structuredClone({ ...input, version: 2, abandoned: entries as CartTombstone[] });
}
export type CartMutationJournal = {
  readUnresolved(): boolean;
  writeUnresolved(value: boolean): void;
  readIntent?(): unknown;
  writeIntent?(value: CartMutationIntent | null): void;
};
const digest = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
async function observedSets(cart: CartSnapshot): Promise<Set<string>> {
  return new Set(await Promise.all(cart.customized.map((line) => digest(prefixOf(line.properties[LINE])))));
}
const logicalState = (cart: CartSnapshot) => JSON.stringify([cart.currency, normalized(cart.items), cart.attributes]);
export type CartApplicationLock = { run<T>(action: () => Promise<T>): Promise<T | null> };
let samePageLocked = false;
const defaultCartLock: CartApplicationLock = {
  async run<T>(action: () => Promise<T>): Promise<T | null> {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request('insignia-customized-cart-v2', { ifAvailable: true }, (lock) =>
        lock ? action() : null,
      );
    }
    if (samePageLocked) return null;
    samePageLocked = true;
    try {
      return await action();
    } finally {
      samePageLocked = false;
    }
  },
};
export function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
const READ_RETRY_BUDGET_MS = 12_000;
export function createAjaxCartAdapter({
  root,
  fetchImpl = fetch,
  journal,
  lock = defaultCartLock,
  now = Date.now,
  wait = waitFor,
}: {
  root: string;
  fetchImpl?: typeof fetch;
  journal?: CartMutationJournal;
  lock?: CartApplicationLock;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}) {
  // Shopify.routes.root is a same-origin locale path, never a remote URL.
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(root)) throw new Error('Invalid locale cart root');
  let applying = false;
  let unresolved = false;
  let intent: CartMutationIntent | null = null;
  function loadIntent() {
    if (!journal?.readIntent) return intent;
    const stored = journal.readIntent();
    const value = parseCartMutationIntent(stored, now());
    if (value && (stored as { version?: unknown }).version !== value.version) saveIntent(value);
    return value;
  }
  function saveIntent(value: CartMutationIntent | null) {
    journal?.writeIntent?.(value);
    journal?.writeUnresolved(value !== null);
    intent = value;
    unresolved = value !== null;
  }
  function settle(value: CartMutationIntent) {
    saveIntent(value.abandoned[0] ? { ...value, phase: 'abandoned', quote: value.abandoned[0].set } : null);
  }
  /**
   * A tombstone stays while a line of its set may be in `cart`; otherwise it goes after three days
   * or once an explicit repair or removal retires it.
   */
  async function prune(list: CartTombstone[], cart: CartSnapshot, retired: ReadonlySet<string> = new Set()) {
    const sets = await observedSets(cart);
    const time = now();
    return list.filter(
      (entry) =>
        (entry.set === LEGACY_SET ? cart.customized.length > 0 : sets.has(entry.set)) ||
        (time - entry.at < TOMBSTONE_LIFETIME_MS && !retired.has(entry.set)),
    );
  }
  async function request(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await fetchImpl(`${root}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      // Shopify explains a 4xx in `description`; show it as plain text without control or bidi
      // characters.
      const failure: unknown = await bounded(response)
        .then((text) => JSON.parse(text))
        .catch(() => null);
      const text =
        failure && typeof failure === 'object' && 'description' in failure && typeof failure.description === 'string'
          ? failure.description
              .replace(/\p{Cf}+/gu, '')
              .replace(/\p{Cc}+/gu, ' ')
              .trim()
              .slice(0, 300)
          : '';
      throw Object.assign(new Error('Cart request failed'), {
        status: response.status,
        // Throttling (often Shopify's HTML bot check) and server errors say nothing about the cart.
        ...(response.status === 429 || response.status >= 500
          ? { transient: true, retryAfter: Number(response.headers.get('Retry-After')) || 0 }
          : {}),
        ...(text ? { description: text } : {}),
      });
    }
    const bodyText = await bounded(response);
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (error) {
      // A bot check or theme redirect page is no answer about the cart either.
      throw Object.assign(error as Error, { transient: true });
    }
    if (parsed && typeof parsed === 'object' && 'errors' in parsed && parsed.errors)
      throw new Error('Cart response error');
    return parsed;
  }
  async function bounded(response: Response): Promise<string> {
    if (!response.body) throw new Error('Missing cart response');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bodyText = '';
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1048576) {
          void reader.cancel().catch(() => {});
          throw new Error('Cart response too large');
        }
        bodyText += decoder.decode(value, { stream: true });
      }
      return bodyText + decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  /**
   * Only reads are repeated, never writes. A retry starts only if its wait ends by `deadline`;
   * `retrySignal` aborts only the waits.
   */
  async function read(
    signal?: AbortSignal,
    deadline = now() + READ_RETRY_BUDGET_MS,
    retrySignal = signal,
  ): Promise<CartSnapshot> {
    for (let attempt = 0; ; attempt++) {
      try {
        return snapshot(await request('cart.js', undefined, signal));
      } catch (error) {
        const { transient, retryAfter } = error as { transient?: unknown; retryAfter?: number };
        const delay = Math.min(Math.max(retryAfter ?? 0, 1), 10) * 1000 + Math.random() * 250;
        if (attempt >= 2 || transient !== true || now() + delay > deadline) throw error;
        await wait(delay, retrySignal);
      }
    }
  }
  async function applyUnlocked(
    buckets: CartBucket[],
    {
      expectedFingerprint,
      repair = false,
      removal = false,
      signal,
    }: { expectedFingerprint: string; repair?: boolean; removal?: boolean; signal?: AbortSignal },
  ): Promise<CartApplication> {
    if (applying) return { status: 'review_required', cart: null, reason: 'busy' };
    const labels = new Map<unknown, string | undefined>();
    const desired = buckets.map((bucket) => {
      const { [LABEL]: label, ...signed } = properties(bucket.properties);
      labels.set(signed[LINE], keptLabel(label));
      return { variantId: variantId(bucket.variantId), quantity: bucket.quantity, properties: signed };
    });
    const written = <T extends CartProperty>(signed: Record<string, T>) => withLabel(signed, labels.get(signed[LINE]));
    if (
      desired.length > 32 ||
      desired.some(
        (bucket) =>
          !Number.isSafeInteger(bucket.quantity) ||
          bucket.quantity < 1 ||
          bucket.quantity > 10000 ||
          Object.keys(bucket.properties).join() !== LINE ||
          (bucket.properties[LINE]?.length ?? 0) <= PREFIX_CHARS,
      ) ||
      new Set(desired.map((bucket) => bucket.properties[LINE])).size !== desired.length ||
      new Set(desired.map((bucket) => prefixOf(bucket.properties[LINE]))).size > 1 ||
      desired.reduce((sum, bucket) => sum + bucket.quantity, 0) > 10000
    )
      throw new Error('Invalid accepted cart vector');
    if (new TextEncoder().encode(JSON.stringify(desired)).byteLength > 65536)
      throw new Error('Accepted cart payload too large');
    if (repair && desired.length) throw new Error('Repair removes observed customization only');
    applying = true;
    // Aborting `signal` ends retry waits only, never a request in flight, so a throttled cart
    // doesn't hold the cross-tab lock long.
    const deadline = now() + READ_RETRY_BUDGET_MS;
    const readNow = () => read(undefined, deadline, signal);
    let current: CartSnapshot | null = null;
    let dispatched = false;
    let pending: CartMutationIntent | null = null;
    const explicit = repair || removal;
    let inherited: ReadonlySet<string> = new Set();
    const succeeded = async (value: CartMutationIntent, cart: CartSnapshot) =>
      explicit ? { ...value, abandoned: await prune(value.abandoned, cart, inherited) } : value;
    try {
      current = await readNow();
      let prior = loadIntent();
      if (prior) {
        const kept = await prune(prior.abandoned, current);
        if (kept.length !== prior.abandoned.length) {
          const first = kept[0];
          prior =
            prior.phase === 'pending'
              ? { ...prior, abandoned: kept }
              : first
                ? { ...prior, abandoned: kept, quote: first.set }
                : null;
          saveIntent(prior);
        }
      }
      inherited = new Set(prior?.abandoned.map((entry) => entry.set));
      const observed = await digest(logicalState(current));
      if (prior?.phase === 'pending' && observed === prior.goal) {
        settle(prior);
        const same = normalized(current.customized) === normalized(desired);
        if (!repair)
          return {
            status: same ? 'applied' : 'review_required',
            cart: current,
            ...(!same ? { reason: 'cart_changed' as const } : {}),
            ...(prior.abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
          };
        prior = loadIntent();
      }
      if (current.fingerprint !== expectedFingerprint)
        return { status: 'review_required', cart: current, reason: 'cart_changed' };
      const quote = prefixOf(desired[0]?.properties[LINE]);
      const quoteDigest = await digest(quote);
      let abandoned = prior?.abandoned ?? [];
      const tombstone = (set: string) =>
        abandoned.some((entry) => entry.set === set) ? abandoned : [...abandoned, { set, at: now() }];
      if (prior?.phase === 'pending' || ((unresolved || journal?.readUnresolved()) && !prior)) {
        if (!repair) return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
        if (prior && prior.quote !== LEGACY_SET) abandoned = tombstone(prior.quote);
        // A legacy boolean has no carrier identity: only a later explicit repair that sees no
        // customized line clears it.
        if (!prior) abandoned = tombstone(LEGACY_SET);
      }
      if (!repair && prior?.phase === 'abandoned') {
        const carrierHashes = await observedSets(current);
        if (
          !abandoned.length ||
          abandoned.some(
            (entry) => entry.set === LEGACY_SET || entry.set === quoteDigest || carrierHashes.has(entry.set),
          ) ||
          abandoned.length >= TOMBSTONES
        )
          return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
      }
      if (abandoned.length > TOMBSTONES)
        return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
      const currency = current.currency;
      const goal = await digest(
        JSON.stringify([current.currency, normalized([...current.ordinary, ...desired]), current.attributes]),
      );
      pending = { version: 2, phase: 'pending', before: observed, goal, quote: quoteDigest, abandoned };
      if (observed === goal) {
        if (explicit && (prior || abandoned.length)) settle(await succeeded(pending, current));
        return {
          status: 'applied',
          cart: current,
          ...(prior || abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
        };
      }
      saveIntent(pending); // The intent is durable before any mutation.
      const own = pending;
      // Add before remove: a refused or interrupted add never costs the buyer their lines. A line
      // already carrying a desired carrier is only resized, as adding identical properties would
      // merge into it.
      const start = current;
      const sameLine = (line: CartLine, bucket: CartBucket) =>
        line.variantId === bucket.variantId &&
        line.sellingPlan === null &&
        JSON.stringify(line.properties) === JSON.stringify(bucket.properties);
      const same = (a: CartLine, b: CartLine) =>
        a.variantId === b.variantId &&
        a.sellingPlan === b.sellingPlan &&
        JSON.stringify(a.properties) === JSON.stringify(b.properties);
      const total = (lines: CartLine[]) => lines.reduce((sum, line) => sum + line.quantity, 0);
      const partsIn = (cart: CartSnapshot, line: CartLine) => cart.items.filter((candidate) => same(candidate, line));
      const keptLine = (bucket: CartBucket) => start.customized.find((line) => sameLine(line, bucket));
      const keptBucket = (line: CartLine) => desired.find((bucket) => sameLine(line, bucket));
      /**
       * Shopify's key covers the discount allocation: a write can re-key other lines, and one
       * naming a gone key lands on another line of the variant. So keys are looked up again by
       * variant, plan and properties.
       */
      const keysIn = (cart: CartSnapshot) => {
        const claimed = new Set<string>();
        return (line: CartLine) => {
          const matches = cart.customized.filter(
            (candidate) =>
              !claimed.has(candidate.key) &&
              candidate.variantId === line.variantId &&
              candidate.sellingPlan === line.sellingPlan &&
              JSON.stringify(candidate.properties) === JSON.stringify(line.properties),
          );
          const match =
            matches.find((candidate) => candidate.key === line.key && candidate.quantity === line.quantity) ??
            matches.find((candidate) => candidate.quantity === line.quantity) ??
            matches.find((candidate) => candidate.key === line.key) ??
            matches[0];
          if (match) claimed.add(match.key);
          return match?.key;
        };
      };
      const additions = desired.filter((bucket) => !keptLine(bucket));
      const items = (buckets: CartBucket[]) => ({
        items: buckets.map((bucket) => ({
          id: bucket.variantId,
          quantity: bucket.quantity,
          properties: written(bucket.properties),
        })),
      });
      type Refusal = { status: number; detail?: string };
      /** Only a 4xx is a definite refusal; any other failure stays unknown. */
      const refusal = (error: unknown): Refusal => {
        const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
        if (status < 400 || status >= 500) throw error;
        return error && typeof error === 'object' && 'description' in error && typeof error.description === 'string'
          ? { status, detail: error.description }
          : { status };
      };
      /** A line is listed before its write. */
      const swapped: { line: CartLine; bucket: CartBucket }[] = [];
      let confirmed = start;
      /** A partial add was undone earlier, so Shopify's words must not come back. */
      let earlierUndone: CartApplication['undone'];
      /**
       * `cart/change.js` above the stock answers 422 yet writes the properties and can remove
       * other lines of the variant; `cart/add.js` is held to the stock. `cart/update.js` ignores
       * it and restores by last key, so change replaced lines back before adding missing ones.
       */
      const restore = async (cart: CartSnapshot, write: (path: string, body: unknown) => Promise<unknown>) => {
        let now = cart;
        const owed = [
          ...start.customized,
          ...start.ordinary.filter((line) => swapped.some((swap) => swap.line.variantId === line.variantId)),
        ].filter((line, index, lines) => lines.findIndex((other) => same(other, line)) === index);
        const missing = () => owed.filter((line) => !partsIn(now, line).length);
        const before = (line: CartLine) => ({
          quantity: total(partsIn(start, line)),
          properties: withLabel(line.properties, start.shown.get(line.key)?.label),
        });
        /** A 422 may have written something as well: read the cart, never assume. */
        const stockHeld = async (path: string, body: unknown) => {
          try {
            await write(path, body);
          } catch (error) {
            if (refusal(error).status !== 422) throw error;
          }
          now = await readNow();
        };
        for (const { line, bucket } of [...swapped].reverse()) {
          const replaced = now.customized.find((candidate) => sameLine(candidate, bucket));
          if (!replaced || partsIn(now, line).length) continue;
          const { quantity, properties } = before(line);
          // Never more than it holds, so the stock cannot refuse it.
          await stockHeld('cart/change.js', {
            id: replaced.key,
            quantity: Math.min(quantity, replaced.quantity),
            properties,
          });
        }
        const settleLines = async (keys: boolean) => {
          const updates = new Map<string, number>();
          for (const line of now.customized)
            if (
              !owed.some((old) => same(old, line)) &&
              desired.some((bucket) => sameLine(line, bucket)) &&
              !swapped.some((swap) => sameLine(line, swap.bucket) && !partsIn(now, swap.line).length)
            )
              updates.set(line.key, 0);
          for (const line of owed) {
            const parts = partsIn(now, line);
            const { quantity } = before(line);
            const key = swapped.some((swap) => same(swap.line, line)) ? undefined : partsIn(confirmed, line)[0]?.key;
            if (!parts.length && keys && key) updates.set(key, quantity);
            // More of a plain line is the buyer's own change.
            else if (isCustomized(line) ? total(parts) !== quantity : total(parts) < quantity)
              for (const [index, part] of parts.entries()) updates.set(part.key, index ? 0 : quantity);
          }
          if (updates.size) now = snapshot(await write('cart/update.js', { updates: Object.fromEntries(updates) }));
        };
        await settleLines(true);
        if (missing().length) {
          await stockHeld('cart/add.js', {
            items: missing().map((line) => ({
              id: line.variantId,
              ...before(line),
              ...(line.sellingPlan ? { selling_plan: line.sellingPlan } : {}),
            })),
          });
          await settleLines(false);
        }
        if (missing().length) throw new Error('An old line could not be restored');
        return now;
      };
      // Once Shopify answered every write, nothing is in flight and the intent settles, even if the
      // undo did not finish. An unanswered undo waits for its goal or explicit repair.
      const failed = async (
        reason: 'rejected' | 'vector_mismatch',
        refused?: Refusal,
        unconfirmed = false,
      ): Promise<CartApplication> => {
        let restored = false;
        let changed = false;
        let landed = false;
        let unanswered = false;
        const write = (path: string, body: unknown) =>
          request(path, body).catch((error: unknown) => {
            const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
            if (status < 400 || status >= 500) unanswered = true;
            throw error;
          });
        try {
          const found = await readNow();
          changed = normalized(found.customized) !== normalized(start.customized);
          landed = normalized(found.customized) !== normalized(confirmed.customized);
          current = await restore(found, write);
          restored = normalized(current.customized) === normalized(start.customized);
        } catch {}
        if (!unanswered) settle(own);
        // Even a refused add of one line can land in part, so a cart not seen back at the start is
        // never reported as refused.
        if (!restored) return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
        const fresh: CartApplication['undone'] =
          reason !== 'rejected'
            ? undefined
            : unconfirmed
              ? changed
                ? 'unconfirmed'
                : undefined
              : landed && refused?.status === 422
                ? 'stock'
                : undefined;
        const undone = fresh ?? (reason === 'rejected' ? earlierUndone : undefined);
        earlierUndone = undone;
        return {
          status: 'review_required',
          cart: current,
          reason,
          ...(refused ? { refusal: refused.status } : {}),
          ...(undone ? { undone } : {}),
          ...(refused?.detail && !undone ? { detail: refused.detail } : {}),
        };
      };
      let removals = start.customized.filter((line) => !keptBucket(line));
      if (additions.length) {
        dispatched = true;
        let refused: Refusal | undefined;
        try {
          await request('cart/add.js', items(additions));
        } catch (error) {
          refused = refusal(error);
        }
        if (!refused) {
          try {
            current = await readNow();
          } catch (error) {
            return failed('rejected', refusal(error), true);
          }
          if (normalized(current.customized) !== normalized([...start.customized, ...additions]))
            return failed('vector_mismatch');
        } else {
          // Shopify checks stock against the variant's whole cart quantity, so a re-signed set
          // needs the old stock twice. Fall back once to replacing in place, with decreases before
          // increases.
          const byQuantity = <T extends { quantity: number }>(list: T[]) =>
            [...list].sort((a, b) => b.quantity - a.quantity);
          const pool = byQuantity(removals);
          const pairs: { line: CartLine; bucket: CartBucket }[] = [];
          const rest: CartBucket[] = [];
          for (const bucket of byQuantity(additions)) {
            const index = pool.findIndex((line) => line.variantId === bucket.variantId && line.sellingPlan === null);
            if (index < 0) rest.push(bucket);
            else pairs.push({ line: pool.splice(index, 1)[0] as CartLine, bucket });
          }
          pairs.sort((a, b) => a.bucket.quantity - a.line.quantity - (b.bucket.quantity - b.line.quantity));
          if (refused.status !== 422 || !pairs.length) return failed('rejected', refused);
          const leaves = (line: CartLine) => pool.some((removed) => same(removed, line));
          const outOfStock = () => Object.assign(new Error('Another line lost its stock'), { status: 422 });
          const undone = await failed('rejected', refused);
          if (undone.reason !== 'rejected' || !undone.cart) return undone;
          saveIntent(own);
          confirmed = undone.cart;
          try {
            for (const pair of pairs) {
              const id = keysIn(confirmed)(pair.line);
              if (!id) {
                // The previous replacement on this variant took its stock.
                if (swapped.some(({ line }) => line.variantId === pair.line.variantId)) throw outOfStock();
                return failed('vector_mismatch');
              }
              swapped.push(pair);
              const next = snapshot(
                await request('cart/change.js', {
                  id,
                  quantity: pair.bucket.quantity,
                  properties: written(pair.bucket.properties),
                }),
              );
              // At exactly the stock Shopify answers 200 and still drops other lines of the
              // variant; only lines that go anyway may be lost so.
              const others = confirmed.items.filter(
                (line) => line.variantId === pair.line.variantId && !same(line, pair.line) && !leaves(line),
              );
              if (others.some((line) => total(partsIn(next, line)) < total(partsIn(confirmed, line))))
                throw outOfStock();
              confirmed = next;
            }
            if (rest.length) await request('cart/add.js', items(rest));
          } catch (error) {
            const again = refusal(error);
            return failed('rejected', again.detail ? again : { ...again, detail: refused.detail });
          }
          try {
            current = await readNow();
          } catch (error) {
            return failed('rejected', refusal(error), true);
          }
          const expected = [...start.customized.filter(keptBucket), ...pairs.map((pair) => pair.bucket), ...rest];
          if (normalized(current.customized.filter((line) => !leaves(line))) !== normalized(expected))
            return failed('vector_mismatch');
          removals = pool;
        }
      }
      // Keys may have changed since the add (discounts split or merge lines), so match by variant,
      // plan and properties.
      const witness = current;
      const changes: (readonly [string, number])[] = witness.customized
        .filter((line) => removals.some((removed) => same(line, removed)))
        .map((line) => [line.key, 0] as const);
      for (const bucket of desired.filter((value) => keptLine(value))) {
        const parts = witness.customized.filter((line) => sameLine(line, bucket));
        if (!parts.length) return failed('vector_mismatch');
        if (total(parts) !== bucket.quantity)
          changes.push(...parts.map((line, index) => [line.key, index ? 0 : bucket.quantity] as const));
      }
      const updates = Object.fromEntries(changes);
      if (Object.keys(updates).length) {
        dispatched = true;
        try {
          // update.js returns the complete post-mutation cart, so it is its own witness.
          current = snapshot(await request('cart/update.js', { updates }));
        } catch (error) {
          return failed('rejected', refusal(error));
        }
      }
      // Two signed sets remain, but nothing is in flight.
      if (desired.length && current.customized.some((line) => prefixOf(line.properties[LINE]) !== quote)) {
        settle(own);
        return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
      }
      // Nothing is in flight. Only customized lines are compared: ordinary lines may change
      // meanwhile.
      const mismatch = current.currency !== currency || normalized(current.customized) !== normalized(desired);
      settle(mismatch ? own : await succeeded(own, current));
      if (mismatch) return { status: 'review_required', cart: current, reason: 'vector_mismatch' };
      return {
        status: 'applied',
        cart: current,
        ...(abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
      };
    } catch {
      try {
        current = await readNow();
      } catch {
        current = null;
      }
      if (dispatched && pending && current && (await digest(logicalState(current))) === pending.goal) {
        settle(await succeeded(pending, current));
        return {
          status: 'applied',
          cart: current,
          ...(pending.abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
        };
      }
      return {
        status: 'review_required',
        cart: current,
        reason: dispatched ? 'mutation_unresolved' : 'cart_unavailable',
      };
    } finally {
      applying = false;
    }
  }
  async function apply(
    buckets: CartBucket[],
    options: { expectedFingerprint: string; repair?: boolean; removal?: boolean; signal?: AbortSignal },
  ): Promise<CartApplication> {
    // Capture the reviewed input before the asynchronous lock.
    const captured = buckets.map((bucket) => ({
      variantId: bucket.variantId,
      quantity: bucket.quantity,
      properties: { ...bucket.properties },
    }));
    const fingerprint = options.expectedFingerprint;
    const repair = options.repair === true;
    const removal = options.removal === true;
    return (
      (await lock.run(() =>
        applyUnlocked(captured, { expectedFingerprint: fingerprint, repair, removal, signal: options.signal }),
      )) ?? {
        status: 'review_required',
        cart: null,
        reason: 'busy',
      }
    );
  }
  /** Only tests call this. */
  async function reconcile(): Promise<CartApplication> {
    return (
      (await lock.run(async () => {
        let current: CartSnapshot | null = null;
        try {
          current = await read();
          const pending = loadIntent();
          if (pending?.phase === 'pending' && (await digest(logicalState(current))) === pending.goal) {
            settle(pending);
            return {
              status: 'applied' as const,
              cart: current,
              ...(pending.abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
            };
          }
        } catch {}
        return { status: 'review_required' as const, cart: current, reason: 'mutation_unresolved' as const };
      })) ?? { status: 'review_required', cart: null, reason: 'busy' }
    );
  }
  async function remove(keys: readonly string[], expectedFingerprint: string): Promise<boolean> {
    return !!(await lock.run(async () => {
      if ((await read()).fingerprint !== expectedFingerprint) return false;
      await request('cart/update.js', { updates: Object.fromEntries(keys.map((key) => [key, 0])) });
      return true;
    }));
  }
  return { read, apply, remove, reconcile };
}
