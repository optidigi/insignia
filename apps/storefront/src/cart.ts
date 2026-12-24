import { keptLabel, withLabel } from './cart-label.ts';
import { isCustomized, LABEL, LEGACY_QUOTE, LINE, PREFIX_CHARS } from './cart-line.ts';

/** Ajax is a non-transactional transport. Only Shopify Functions authorize purchase. */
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
  /** By line key, for presentation only: the product's title, the observed unit price in hundredths and the line's
   * readable label. Kept apart from the lines, which are compared and sent to the server as they are. */
  shown: ReadonlyMap<string, { title?: string; unitPrice?: number; label?: string }>;
};
export type CartApplication = {
  status: 'applied' | 'review_required';
  cart: CartSnapshot | null;
  recovery?: 'late_effects_possible';
  /**
   * `rejected`: Shopify refused a write with a 4xx (typically stock) and the cart is back at its starting
   * customized lines, so nothing is left pending. `detail` carries Shopify's own explanation when it gave one.
   */
  reason?: 'cart_changed' | 'mutation_unresolved' | 'vector_mismatch' | 'cart_unavailable' | 'busy' | 'rejected';
  /** The HTTP status of the refusal behind `rejected` (422 is Shopify's stock/limit refusal). */
  refusal?: number;
  /**
   * Set when `rejected` came with compensation that undid what this application had written, so Shopify's own
   * words would misdescribe the cart. `stock`: a 422 that landed in part ("Only 50 items were added") and was
   * undone; `unconfirmed`: the add was accepted but the witness read failed, so the lines were undone. `detail` is
   * then withheld.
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
/** A line's properties without its readable label, which nothing may refuse, compare or send to the server. */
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
 * A canonical form of cart lines. Without keys, lines with the same variant, plan and properties are one line with
 * their summed quantity: checkout and discounts split one line into several (e.g. "Buy X get Y", owner decision
 * 21 December 2026, CART-LINE-V3.md), so every comparison of what was requested with what the cart holds is by sum.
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
  // A write's answer still lists a line that Shopify took out with quantity 0; `cart.js` does not.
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
  if (attributes[LEGACY_QUOTE] === '') delete attributes[LEGACY_QUOTE];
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
/**
 * An abandoned signed set whose write had an unknown outcome and might still land: the digest of its shared v3
 * prefix (`LEGACY_SET` for an identity-free legacy uncertainty) and when this tab wrote it (epoch milliseconds).
 */
export type CartTombstone = { set: string; at: number };
export type CartMutationIntent = {
  version: 2;
  phase: 'pending' | 'abandoned';
  /**
   * The digest of the whole cart before the write. Once Shopify answered every write of the application but the
   * cart could not be seen back at its start, the digest of its starting customized lines (`startDigest`) instead: a
   * later read that finds them there settles the intent. The two digests never coincide, so an intent with a write
   * still unanswered only settles at its goal or by explicit repair.
   */
  before: string;
  goal: string;
  quote: string;
  abandoned: CartTombstone[];
};
/** A journal holds at most this many tombstones; a full journal refuses new sets until an explicit repair. */
const TOMBSTONES = 4;
/** A signed line is never valid after D+2 (CART-LINE-V3), so three days after a tombstone was written its set can no longer be admitted anywhere. */
const TOMBSTONE_LIFETIME_MS = 3 * 86_400_000;
/** SHA-256 of the empty string: the tombstone of a legacy boolean-only uncertainty, which has no carrier identity. */
const LEGACY_SET = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const isDigest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
/**
 * Validates a journal entry. A version-1 entry predates dated tombstones: each of its tombstones counts as written
 * at `now`, so a caller that persists the result lets it expire three days after this first read.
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
/** Digests of every signed set with a carrier in the cart: v3 prefixes and historical v2 quotes. */
async function observedSets(cart: CartSnapshot): Promise<Set<string>> {
  const carriers = [
    cart.attributes[LEGACY_QUOTE],
    ...cart.customized.map((line) => line.properties[LEGACY_QUOTE]),
    ...cart.customized.map((line) =>
      Object.hasOwn(line.properties, LINE) ? prefixOf(line.properties[LINE]) : undefined,
    ),
  ].filter((v) => typeof v === 'string');
  return new Set(await Promise.all(carriers.map((v) => digest(String(v)))));
}
const logicalState = (cart: CartSnapshot) => JSON.stringify([cart.currency, normalized(cart.items), cart.attributes]);
/** The digest of a cart's customized lines alone, domain-separated from every `logicalState` digest. */
const startDigest = (cart: CartSnapshot) => digest(JSON.stringify(['customized', normalized(cart.customized)]));
export type CartApplicationLock = { run<T>(action: () => Promise<T>): Promise<T | null> };
let samePageLocked = false;
const defaultCartLock: CartApplicationLock = {
  async run<T>(action: () => Promise<T>): Promise<T | null> {
    // Browser Locks are origin scoped, so locales/instances/tabs share one cart.
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request('insignia-customized-cart-v2', { ifAvailable: true }, (lock) =>
        lock ? action() : null,
      );
    }
    // A local UX fallback cannot serialize other tabs or external theme writes.
    if (samePageLocked) return null;
    samePageLocked = true;
    try {
      return await action();
    } finally {
      samePageLocked = false;
    }
  },
};
/** Resolves after `ms`, or rejects with the signal's reason as soon as it aborts. */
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
/** All transient cart-read retries of one read or one application together wait at most this long. */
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
  /** The pause before a cart read is retried (tests replace it). */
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
    // An entry written before tombstones carried a date is dated by this first read, so it expires three days later.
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
   * Owner decision, 12 November 2026 (#371): a tombstone is kept while a line of its set may be in `cart` (any
   * customized line for the identity-free legacy one). Otherwise it is dropped three days after it was written, or
   * when it is in `retired`: the tombstones a successful explicit repair or removal found when it began.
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
      // A 4xx refusal is a definite outcome; Shopify explains it (e.g. stock) in `description`, shown as plain
      // text without control or bidi/format characters.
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
      // A page in place of cart JSON (a bot check, a theme redirect) is not an answer about the cart either.
      throw Object.assign(error as Error, { transient: true });
    }
    if (parsed && typeof parsed === 'object' && 'errors' in parsed && parsed.errors)
      throw new Error('Cart response error');
    return parsed;
  }
  /** Reads a response body as text, refusing more than 1 MiB. */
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
   * A cart read is safe to repeat: a transient answer is read again at most twice, after `Retry-After` clamped to
   * 1–10 s plus up to 250 ms jitter, like an acceptance on `BUSY`. Nothing that writes is ever repeated. A retry
   * starts only if its wait ends by `deadline` (one shared budget per application). `signal` aborts the read and
   * its waits; `retrySignal` only the waits.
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
    /** By carrier, the readable label to write beside it. Never part of what is checked or compared. */
    const labels = new Map<unknown, string | undefined>();
    // Validate the captured vector before dispatch.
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
    // Retries of every cart read in this application share one budget; aborting `signal` ends their waits only,
    // never a request in flight, so the cross-tab lock is not held for long by a throttled cart.
    const deadline = now() + READ_RETRY_BUDGET_MS;
    const readNow = () => read(undefined, deadline, signal);
    let current: CartSnapshot | null = null;
    let dispatched = false;
    let pending: CartMutationIntent | null = null;
    /** Explicit repair or removal of customized lines: on success it retires the tombstones it found (#371). */
    const explicit = repair || removal;
    let inherited: ReadonlySet<string> = new Set();
    /** The intent to settle on success: an explicit operation drops the tombstones it may clear in `cart`. */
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
        const same =
          normalized(current.customized) === normalized(desired) && current.attributes[LEGACY_QUOTE] === undefined;
        if (!repair)
          return {
            status: same ? 'applied' : 'review_required',
            cart: current,
            ...(!same ? { reason: 'cart_changed' as const } : {}),
            ...(prior.abandoned.length ? { recovery: 'late_effects_possible' as const } : {}),
          };
        prior = loadIntent();
      }
      // Nothing of an answered but unseen write is in flight: a cart back at its starting customized lines settles it
      // (spec §8.4), so a refusal whose cart was unreadable does not block the next Add once the cart can be read.
      if (prior?.phase === 'pending' && prior.before === (await startDigest(current))) {
        settle(prior);
        prior = loadIntent();
        inherited = new Set(prior?.abandoned.map((entry) => entry.set));
      }
      if (current.fingerprint !== expectedFingerprint)
        return { status: 'review_required', cart: current, reason: 'cart_changed' };
      // The journal identifies an effect by its signed set: the shared v3 prefix.
      const quote = prefixOf(desired[0]?.properties[LINE]);
      const quoteDigest = await digest(quote);
      let abandoned = prior?.abandoned ?? [];
      const tombstone = (set: string) =>
        abandoned.some((entry) => entry.set === set) ? abandoned : [...abandoned, { set, at: now() }];
      if (prior?.phase === 'pending' || ((unresolved || journal?.readUnresolved()) && !prior)) {
        if (!repair) return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
        if (prior && prior.quote !== LEGACY_SET) abandoned = tombstone(prior.quote);
        // A legacy boolean has no carrier identity. Retain an empty-carrier digest as an unknown-effect
        // tombstone; only a later successful explicit repair that observes no customized line clears it.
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
      // v3 writes no cart attribute; a leftover v2 quote attribute is cleared with the removal.
      const attrs = { ...current.attributes };
      delete attrs[LEGACY_QUOTE];
      const goal = await digest(
        JSON.stringify([current.currency, normalized([...current.ordinary, ...desired]), stableProperties(attrs)]),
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
      saveIntent(pending); // Closed digest-only intent is durable before any mutation.
      const own = pending;
      // Add before remove (#339): a refused or interrupted add never costs the buyer the lines they had.
      // Old and new sets side by side are a tolerated transient state (spec §6.3: cart interaction stays
      // possible, checkout requires one set). A line already carrying a desired carrier is kept and only
      // resized: adding identical properties again would merge into it.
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
      /** Every part of `line` in `cart`: a discount can split it. */
      const partsIn = (cart: CartSnapshot, line: CartLine) => cart.items.filter((candidate) => same(candidate, line));
      const keptLine = (bucket: CartBucket) => start.customized.find((line) => sameLine(line, bucket));
      /** The bucket a line already carries: every part of a split line belongs to it. */
      const keptBucket = (line: CartLine) => desired.find((bucket) => sameLine(line, bucket));
      /**
       * Finds lines' keys in `cart` by variant, plan and properties. Shopify's key also covers the line's discount
       * allocation, so a write that changes which lines an automatic discount reaches re-keys other lines; and a
       * write naming a key no longer in the cart lands on another line of that variant instead of failing. A discount
       * can also split one line into several with the same properties, so each lookup claims a different cart line:
       * first its own key with the same quantity, then any line of the same quantity (a discount can move a key between
       * halves without changing their quantities), then its own key, else any unclaimed match.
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
      const legacyQuote = start.attributes[LEGACY_QUOTE] !== undefined;
      const items = (buckets: CartBucket[]) => ({
        items: buckets.map((bucket) => ({
          id: bucket.variantId,
          quantity: bucket.quantity,
          properties: written(bucket.properties),
        })),
      });
      type Refusal = { status: number; detail?: string };
      /** A 4xx is a definite refusal; any other failure (network, abort, timeout) stays unknown and propagates. */
      const refusal = (error: unknown): Refusal => {
        const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
        if (status < 400 || status >= 500) throw error;
        return error && typeof error === 'object' && 'description' in error && typeof error.description === 'string'
          ? { status, detail: error.description }
          : { status };
      };
      /** Old lines the stock fallback replaces in place, newest last. A line is listed before its write. */
      const swapped: { line: CartLine; bucket: CartBucket }[] = [];
      /** The cart as Shopify last confirmed it before a write that may be refused. */
      let confirmed = start;
      /** An earlier compensation undid a partial add; a later refusal in the stock fallback must not revive Shopify's words. */
      let earlierUndone: CartApplication['undone'];
      /**
       * Brings the cart back to `start` after a definite refusal, whatever Shopify made of the refused write. It
       * compares the cart with `start` and writes only the difference. Measured on staging, 24 December 2026:
       * - `cart/change.js` above the stock answers 422 and still writes the new properties. That line takes the stock
       *   newer lines leave, and older lines of the same variant leave the cart, plain ones too. With a 200 as well,
       *   when the line itself just fits;
       * - `cart/update.js` does not look at the stock, and brings such a line back whole by its last key. The old key of
       *   a line that got other properties, or that a buyer removed, lands on another line instead: replaced lines are
       *   changed back first, and what is still missing then is added again;
       * - `cart/add.js` is held to the stock and leaves other lines alone.
       * A line this application wrote is removed only when the old line it replaced is in the cart (B3).
       */
      const restore = async (cart: CartSnapshot, write: (path: string, body: unknown) => Promise<unknown>) => {
        let now = cart;
        const owed = [
          ...start.customized,
          // Only a refused replacement can cost a plain line, and only of its own variant.
          ...start.ordinary.filter((line) => swapped.some((swap) => swap.line.variantId === line.variantId)),
        ].filter((line, index, lines) => lines.findIndex((other) => same(other, line)) === index);
        const missing = () => owed.filter((line) => !partsIn(now, line).length);
        const before = (line: CartLine) => ({
          quantity: total(partsIn(start, line)),
          properties: withLabel(line.properties, start.shown.get(line.key)?.label),
        });
        /** A 422 may have written something as well: the cart is read, never assumed. */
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
          // Never more than it holds, so the stock cannot refuse it: the whole quantity follows below.
          await stockHeld('cart/change.js', {
            id: replaced.key,
            quantity: Math.min(quantity, replaced.quantity),
            properties,
          });
        }
        /** Our lines whose old line is back go, old lines get their whole quantity, and with `keys` dropped ones return. */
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
        // Also a plain line: the cart is then not as it was, whatever its customized lines say.
        if (missing().length) throw new Error('An old line could not be restored');
        return now;
      };
      // After a definite failure, undo this application's own writes (B1). Only a cart whose customized lines are back
      // at the start settles the intent here. Anything else stays unresolved: if every write was answered, a later
      // application's first clean read that finds the start lines settles it (§8.4); otherwise it waits for its goal or
      // explicit repair.
      const failed = async (
        reason: 'rejected' | 'vector_mismatch',
        refused?: Refusal,
        unconfirmed = false,
      ): Promise<CartApplication> => {
        let restored = false;
        /** The cart held something of what this application wrote. */
        let changed = false;
        /** The refused write itself changed the cart. */
        let landed = false;
        /** A compensating write went unanswered (no 4xx): its effect may still land. */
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
        } catch {
          /* The compensation's own outcome is unknown, or it could not restore every line. */
        }
        // Even a refused add of one line can land in part ("Only 50 items were added"), so an outcome not seen back at
        // the start stays unresolved (#339). If Shopify answered every write, nothing is in flight: the next read that
        // finds the starting customized lines settles it, without a tombstone.
        if (!restored) {
          if (!unanswered) saveIntent({ ...own, before: await startDigest(start) });
          return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
        }
        settle(own);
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
          // Shopify's explanation describes its refusal, not the cart after our undo.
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
          // Remove nothing unless the witness shows exactly the added lines beside the untouched old ones.
          if (normalized(current.customized) !== normalized([...start.customized, ...additions]))
            return failed('vector_mismatch');
        } else {
          // Shopify checks stock against the variant's whole cart quantity, so a re-signed set needs the old
          // lines' stock twice. Fall back once to replacing old lines of the same variant in place (change.js
          // keeps the line and needs stock only for an increase), after undoing any partial add. The largest
          // lines pair first and decreases run before increases, so a swap rarely needs stock still held elsewhere.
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
          /** An old line, or the half of one that a discount split, that no new line replaces. */
          const leaves = (line: CartLine) => pool.some((removed) => same(removed, line));
          const outOfStock = () => Object.assign(new Error('Another line lost its stock'), { status: 422 });
          const undone = await failed('rejected', refused);
          // Only a cart seen back at its start may be written again.
          if (undone.reason !== 'rejected' || !undone.cart) return undone;
          saveIntent(own); // The same intent covers the fallback.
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
              // Up to exactly the stock Shopify answers 200, and still takes other lines of the variant out. Only
              // lines that go anyway may be lost like that.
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
            // Shopify accepted the fallback but its witness read stayed refused: undone as unconfirmed, not refused.
            return failed('rejected', refusal(error), true);
          }
          const expected = [...start.customized.filter(keptBucket), ...pairs.map((pair) => pair.bucket), ...rest];
          if (normalized(current.customized.filter((line) => !leaves(line))) !== normalized(expected))
            return failed('vector_mismatch');
          removals = pool;
        }
      }
      // Lines are named by their keys in the witness, which may differ from their keys before the add, and a discount
      // may have split or merged them since: every witness line of a removed line's variant, plan and properties goes.
      const witness = current;
      const changes: (readonly [string, number])[] = witness.customized
        .filter((line) => removals.some((removed) => same(line, removed)))
        .map((line) => [line.key, 0] as const);
      // A kept line may be split into parts (each with the bucket's properties): when their sum is not the bucket's
      // quantity, the first part takes the whole quantity and the others are removed; Shopify may split it again.
      for (const bucket of desired.filter((value) => keptLine(value))) {
        const parts = witness.customized.filter((line) => sameLine(line, bucket));
        if (!parts.length) return failed('vector_mismatch');
        if (total(parts) !== bucket.quantity)
          changes.push(...parts.map((line, index) => [line.key, index ? 0 : bucket.quantity] as const));
      }
      const updates = Object.fromEntries(changes);
      if (Object.keys(updates).length || legacyQuote) {
        dispatched = true;
        try {
          // update.js returns the complete post-mutation cart, so it is its own witness. Only a leftover v2
          // quote attribute is cleared here, in the same request.
          current = snapshot(
            await request('cart/update.js', {
              updates,
              ...(legacyQuote ? { attributes: { [LEGACY_QUOTE]: '' } } : {}),
            }),
          );
        } catch (error) {
          return failed('rejected', refusal(error));
        }
      }
      // An old line that survived an acknowledged removal leaves two signed sets: explicit repair (NB1).
      if (desired.length && current.customized.some((line) => prefixOf(line.properties[LINE]) !== quote))
        return { status: 'review_required', cart: current, reason: 'mutation_unresolved' };
      // Every write above was acknowledged: nothing is in flight. The customized lines are what this
      // application owns; ordinary lines and foreign attributes may change meanwhile (theme drawer, other tab).
      const mismatch =
        current.attributes[LEGACY_QUOTE] !== undefined ||
        current.currency !== currency ||
        normalized(current.customized) !== normalized(desired);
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
    // Lock acquisition is asynchronous too: capture reviewed input first.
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
  /** Goal-only: settles a pending intent only when the cart is at its goal. The start-lines settle (§8.4)
   * runs on the first read of the next application, not here. Test-only today. */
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
  /**
   * Takes lines out for good, in one write. `false`: nothing was written, because the cart changed or another tab is
   * changing it. An unknown earlier write stays as it is: only an explicit repair retires it.
   */
  async function remove(keys: readonly string[], expectedFingerprint: string): Promise<boolean> {
    return !!(await lock.run(async () => {
      if ((await read()).fingerprint !== expectedFingerprint) return false;
      await request('cart/update.js', { updates: Object.fromEntries(keys.map((key) => [key, 0])) });
      return true;
    }));
  }
  return { read, apply, remove, reconcile };
}
