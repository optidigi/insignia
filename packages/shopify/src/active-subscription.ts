import { randomUUID } from 'node:crypto';
import { hasControlCharacters, isCredentialText } from '@insignia/application';
import { transientStatus } from './admin-deadline.js';
import { partnerInstant } from './partner-instant.js';
/** The §6.9 trial-to-cycle compatibility is qualified at this version: change it only with requalification. */
export const PARTNER_API_VERSION = '2026-07' as const;
export const ACTIVE_SUBSCRIPTION_SCHEMA_VERSION = 'm4-active-subscription-v1' as const;

export type PartnerSubscriptionFailureKind =
  | 'invalid_request'
  | 'auth_or_permission'
  | 'app_not_public'
  | 'shop_not_found'
  | 'feature_unavailable'
  | 'rate_limited'
  | 'network_or_timeout'
  | 'provider_unavailable'
  /** A retired version or changed schema: fails on every retry. */
  | 'provider_error'
  | 'malformed_response';
export class PartnerSubscriptionError extends Error {
  constructor(readonly kind: PartnerSubscriptionFailureKind) {
    super(`Partner active subscription read failed: ${kind}`);
    this.name = 'PartnerSubscriptionError';
  }
  get transient(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'provider_unavailable' || this.kind === 'network_or_timeout';
  }
}
export type SubscriptionPrice =
  | { kind: 'flat'; providerTypename: 'FlatRatePrice'; active: boolean; currency: string; amount: string }
  | {
      kind: 'tiered';
      providerTypename: 'TieredPrice';
      active: boolean;
      currency: string;
      tiersMode: 'VOLUME' | 'GRADUATED';
      tiers: { upTo: number | null; amountPerUnit: string; amount: string }[];
    };
export type SubscriptionItem = {
  handle: string;
  price: SubscriptionPrice;
  discount: {
    amount: string | null;
    percentage: string | null;
    originalDiscountCycles: number | null;
    remainingDiscountCycles: number | null;
    discountEndsAt: string | null;
  } | null;
  usage: { quantity: string; cost: { amount: string; currencyCode: string } } | null;
};
export type ActiveSubscriptionSnapshot = {
  schemaVersion: typeof ACTIVE_SUBSCRIPTION_SCHEMA_VERSION;
  sourceApiVersion: typeof PARTNER_API_VERSION;
  appId: string;
  shopId: string;
  observedAt: string;
  active: boolean;
  billingPeriod: 'ANNUAL' | 'EVERY_30_DAYS' | null;
  cancelAtEndOfCycle: boolean;
  trialEndsAt: string | null;
  currentBillingCycle: { startTime: string; endTime: string } | null;
  items: SubscriptionItem[];
  pendingUpdate: { billingPeriod: 'ANNUAL' | 'EVERY_30_DAYS'; itemHandles: string[] } | null;
};
export interface PartnerGraphqlTransport {
  query(input: { query: string; variables: { appId: string; shopId: string; since?: string } }): Promise<string>;
}

export const ACTIVE_SUBSCRIPTION_QUERY = `query ActiveSubscription($appId: ID!, $shopId: ID!) {
  activeSubscription(appId: $appId, shopId: $shopId) {
    app { id } shop { id } billingPeriod cancelAtEndOfCycle trialEndsAt
    currentBillingCycle { startTime endTime }
    items {
      handle price { __typename active currency
        ... on FlatRatePrice { amount }
        ... on TieredPrice { tiersMode tiers { upTo amountPerUnit amount } }
      }
      discount { amount percentage originalDiscountCycles remainingDiscountCycles discountEndsAt }
      usage { quantity cost { amount currencyCode } }
    }
    pendingUpdate { billingPeriod items { handle } }
  }
}`;
/** `first`: the oldest since then. Without an end, Shopify looks 30 days ahead. Never ask for `reasonDescription`: those are
 * the merchant's own words. */
export const UNINSTALL_REASON_QUERY = `query UninstallReason($appId: ID!, $shopId: ID!, $since: DateTime!) {
  events(
    filter: { subjectId: $appId, shopId: $shopId, eventTypes: [RELATIONSHIP_UNINSTALLED], occurredAtMin: $since }
    orderBy: OCCURRED_AT_ASC
    first: 1
  ) {
    edges { node { ... on Relationship { reason } } }
  }
}`;
const QUERIES = [ACTIVE_SUBSCRIPTION_QUERY, UNINSTALL_REASON_QUERY];
const malformed = (): never => {
  throw new PartnerSubscriptionError('malformed_response');
};
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return malformed();
  return value as Record<string, unknown>;
}
function nonempty(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || hasControlCharacters(value)) return malformed();
  return value;
}
function gid(value: unknown, type: 'App' | 'Shop'): string {
  const id = nonempty(value);
  if (!new RegExp(`^gid://shopify/${type}/[0-9]+$`).test(id)) return malformed();
  return id;
}
function decimal(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) || value.length > 128) return malformed();
  return value;
}
const WIRE_NUMBER = Symbol('Partner JSON numeric token');
type WireNumber = { readonly [WIRE_NUMBER]: string };
function wireNumber(value: unknown): string {
  if (!value || typeof value !== 'object' || !(WIRE_NUMBER in value)) return malformed();
  const lexical = (value as WireNumber)[WIRE_NUMBER];
  if (typeof lexical !== 'string') return malformed();
  return lexical;
}
function floatDecimal(value: unknown): string {
  const lexical = wireNumber(value);
  const parts = lexical.match(/^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!parts || lexical.length > 128) return malformed();
  const integerPart = parts[1];
  if (!integerPart) return malformed();
  if (!parts[3]) return lexical;
  const exponent = Number(parts[3]);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 128) return malformed();
  const digits = integerPart + (parts[2] ?? '');
  const point = integerPart.length + exponent;
  const expanded =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${'0'.repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (expanded.length > 256) return malformed();
  return expanded.replace(/^0+(?=\d)/, '');
}
function optionalDecimal(value: unknown): string | null {
  return value == null ? null : decimal(value);
}
function integer(value: unknown): number {
  const lexical = wireNumber(value);
  if (!/^(?:0|[1-9]\d*)$/.test(lexical)) return malformed();
  const number = Number(lexical);
  if (!Number.isSafeInteger(number)) return malformed();
  return number;
}
function optionalInteger(value: unknown): number | null {
  return value == null ? null : integer(value);
}
function timestamp(value: unknown): string {
  return partnerInstant(value) ?? malformed();
}
function optionalTimestamp(value: unknown): string | null {
  return value == null ? null : timestamp(value);
}
function period(value: unknown): 'ANNUAL' | 'EVERY_30_DAYS' {
  if (value !== 'ANNUAL' && value !== 'EVERY_30_DAYS') return malformed();
  return value;
}
function currency(value: unknown): string {
  const code = nonempty(value);
  if (!/^[A-Z]{3}$/.test(code)) return malformed();
  return code;
}
function handle(value: unknown): string {
  const id = nonempty(value);
  if (id.trim() !== id) return malformed();
  return id;
}
function price(value: unknown): SubscriptionPrice {
  const p = record(value);
  if (typeof p.active !== 'boolean') return malformed();
  const code = currency(p.currency);
  if (p.__typename === 'FlatRatePrice')
    return {
      kind: 'flat',
      providerTypename: 'FlatRatePrice',
      active: p.active,
      currency: code,
      amount: decimal(p.amount),
    };
  if (
    p.__typename !== 'TieredPrice' ||
    (p.tiersMode !== 'VOLUME' && p.tiersMode !== 'GRADUATED') ||
    !Array.isArray(p.tiers) ||
    p.tiers.length === 0 ||
    p.tiers.length > 100
  )
    return malformed();
  const tiers = p.tiers.map((raw: unknown) => {
    const tier = record(raw);
    return {
      upTo: optionalInteger(tier.upTo),
      amountPerUnit: decimal(tier.amountPerUnit),
      amount: decimal(tier.amount),
    };
  });
  for (let i = 0; i < tiers.length; i++) {
    const current = tiers[i];
    if (!current) return malformed();
    const previous = tiers[i - 1];
    if (
      (current.upTo === null && i !== tiers.length - 1) ||
      (current.upTo !== null &&
        (current.upTo === 0 ||
          (previous?.upTo !== undefined && previous.upTo !== null && current.upTo <= previous.upTo)))
    )
      return malformed();
  }
  return {
    kind: 'tiered',
    providerTypename: 'TieredPrice',
    active: p.active,
    currency: code,
    tiersMode: p.tiersMode,
    tiers,
  };
}
function item(value: unknown): SubscriptionItem {
  const raw = record(value);
  const parsedPrice = price(raw.price);
  const discount =
    raw.discount == null
      ? null
      : (() => {
          const d = record(raw.discount);
          const amount = optionalDecimal(d.amount);
          const percentage = d.percentage == null ? null : floatDecimal(d.percentage);
          if (amount === null && percentage === null) return malformed();
          const originalDiscountCycles = optionalInteger(d.originalDiscountCycles);
          const remainingDiscountCycles = optionalInteger(d.remainingDiscountCycles);
          if (
            originalDiscountCycles !== null &&
            remainingDiscountCycles !== null &&
            remainingDiscountCycles > originalDiscountCycles
          )
            return malformed();
          return {
            amount,
            percentage,
            originalDiscountCycles,
            remainingDiscountCycles,
            discountEndsAt: optionalTimestamp(d.discountEndsAt),
          };
        })();
  const usage =
    raw.usage == null
      ? null
      : (() => {
          if (parsedPrice.kind !== 'tiered') return malformed();
          const u = record(raw.usage);
          const cost = record(u.cost);
          const currencyCode = currency(cost.currencyCode);
          if (currencyCode !== parsedPrice.currency) return malformed();
          return { quantity: floatDecimal(u.quantity), cost: { amount: decimal(cost.amount), currencyCode } };
        })();
  return { handle: handle(raw.handle), price: parsedPrice, discount, usage };
}
function distinctHandles(items: SubscriptionItem[]): void {
  if (new Set(items.map((entry) => entry.handle)).size !== items.length) malformed();
}
/** Quotes numeric tokens so GraphQL Float values keep their exact wire representation. */
function parseProviderJson(body: string): unknown {
  if (typeof body !== 'string' || body.length > 256 * 1024) return malformed();
  const nonce = randomUUID();
  const prefix = `__insignia_wire_${nonce}_`;
  if (body.includes(prefix)) return malformed();
  const numericTokens = new Map<string, string>();
  let result = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i);
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      result += ch;
    } else if (ch === '-' || /[0-9]/.test(ch)) {
      const match = body.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (!match) return malformed();
      const marker = `${prefix}${numericTokens.size}__`;
      numericTokens.set(marker, match[0]);
      result += JSON.stringify(marker);
      i += match[0].length - 1;
    } else result += ch;
  }
  try {
    return JSON.parse(result, (_key, value: unknown) =>
      typeof value === 'string' && numericTokens.has(value) ? { [WIRE_NUMBER]: numericTokens.get(value) } : value,
    ) as unknown;
  } catch {
    return malformed();
  }
}
async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 256 * 1024) {
        await reader.cancel().catch(() => {});
        return malformed();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length).toString('utf8');
}
function classifyGraphql(errors: unknown): PartnerSubscriptionFailureKind {
  if (!Array.isArray(errors) || errors.length === 0) return 'malformed_response';
  const first = record(errors[0]);
  const message = typeof first.message === 'string' ? first.message : '';
  const code =
    first.extensions && typeof first.extensions === 'object'
      ? (first.extensions as Record<string, unknown>).code
      : null;
  if (message === 'Only public apps can access active subscription') return 'app_not_public';
  if (message === 'Shop not found') return 'shop_not_found';
  if (/feature.*not enabled/i.test(message)) return 'feature_unavailable';
  if (code === '401' || code === '403') return 'auth_or_permission';
  const codes = errors.map((error) => {
    const extensions = record(error).extensions;
    return extensions && typeof extensions === 'object' ? (extensions as Record<string, unknown>).code : null;
  });
  if (codes.some((value) => value === '429' || value === 'THROTTLED')) return 'rate_limited';
  if (codes.some((value) => value === 'INTERNAL_SERVER_ERROR')) return 'provider_unavailable';
  if (/access denied|forbidden|permission|unauthorized/i.test(message)) return 'auth_or_permission';
  return 'provider_error';
}
async function ask(transport: PartnerGraphqlTransport, input: Parameters<PartnerGraphqlTransport['query']>[0]) {
  let body: string;
  try {
    body = await transport.query(input);
  } catch (error) {
    if (error instanceof PartnerSubscriptionError) throw error;
    throw new PartnerSubscriptionError('network_or_timeout');
  }
  const envelope = record(parseProviderJson(body));
  if (envelope.errors != null) throw new PartnerSubscriptionError(classifyGraphql(envelope.errors));
  return record(envelope.data);
}
/** What the merchant chose at the first uninstall since then. Null when Shopify doesn't know it yet. */
export async function readUninstallReason(
  transport: PartnerGraphqlTransport,
  input: { appId: string; shopId: string; since: string },
): Promise<string | null> {
  const { edges } = record((await ask(transport, { query: UNINSTALL_REASON_QUERY, variables: input })).events);
  if (!Array.isArray(edges)) return malformed();
  if (edges.length === 0) return null;
  const { reason } = record(record(edges[0]).node);
  if (reason != null && typeof reason !== 'string') return malformed();
  return reason?.trim() || null;
}
export function createActiveSubscriptionClient(config: { transport: PartnerGraphqlTransport; now?: () => Date }) {
  return {
    async read(input: { appId: string; shopId: string }): Promise<ActiveSubscriptionSnapshot> {
      if (!/^gid:\/\/shopify\/App\/[0-9]+$/.test(input.appId) || !/^gid:\/\/shopify\/Shop\/[0-9]+$/.test(input.shopId))
        throw new PartnerSubscriptionError('invalid_request');
      const observedAt = (config.now ?? (() => new Date()))();
      if (!Number.isFinite(observedAt.getTime())) throw new PartnerSubscriptionError('invalid_request');
      const data = await ask(config.transport, { query: ACTIVE_SUBSCRIPTION_QUERY, variables: input });
      const shared = {
        schemaVersion: ACTIVE_SUBSCRIPTION_SCHEMA_VERSION,
        sourceApiVersion: PARTNER_API_VERSION,
        appId: input.appId,
        shopId: input.shopId,
        observedAt: observedAt.toISOString(),
      };
      if (data.activeSubscription === null)
        return {
          ...shared,
          active: false,
          billingPeriod: null,
          cancelAtEndOfCycle: false,
          trialEndsAt: null,
          currentBillingCycle: null,
          items: [],
          pendingUpdate: null,
        };
      const subscription = record(data.activeSubscription);
      if (
        gid(record(subscription.app).id, 'App') !== input.appId ||
        gid(record(subscription.shop).id, 'Shop') !== input.shopId ||
        typeof subscription.cancelAtEndOfCycle !== 'boolean'
      )
        return malformed();
      const trialEndsAt = optionalTimestamp(subscription.trialEndsAt);
      const cycle =
        subscription.currentBillingCycle === null
          ? null
          : (() => {
              const c = record(subscription.currentBillingCycle);
              const startTime = timestamp(c.startTime);
              const endTime = timestamp(c.endTime);
              if (startTime >= endTime) return malformed();
              return { startTime, endTime };
            })();
      if (trialEndsAt === null && cycle === null) return malformed();
      if (trialEndsAt !== null) {
        // Observed at 2026-07: Shopify can keep the ended trial beside the current cycle. Keep both facts; accept
        // neither an overlap nor a future or expired cycle as that transition.
        if (cycle === null) {
          if (trialEndsAt <= shared.observedAt) return malformed();
        } else if (
          !(trialEndsAt <= cycle.startTime && cycle.startTime <= shared.observedAt && shared.observedAt < cycle.endTime)
        ) {
          return malformed();
        }
      }
      if (!Array.isArray(subscription.items) || subscription.items.length === 0 || subscription.items.length > 100)
        return malformed();
      const items = subscription.items.map(item);
      distinctHandles(items);
      items.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
      const pendingUpdate =
        subscription.pendingUpdate == null
          ? null
          : (() => {
              const p = record(subscription.pendingUpdate);
              if (!Array.isArray(p.items) || p.items.length === 0 || p.items.length > 100) return malformed();
              const itemHandles = p.items.map((raw: unknown) => handle(record(raw).handle)).sort();
              if (new Set(itemHandles).size !== itemHandles.length) return malformed();
              return { billingPeriod: period(p.billingPeriod), itemHandles };
            })();
      return {
        ...shared,
        active: true,
        billingPeriod: period(subscription.billingPeriod),
        cancelAtEndOfCycle: subscription.cancelAtEndOfCycle,
        trialEndsAt,
        currentBillingCycle: cycle,
        items,
        pendingUpdate,
      };
    },
  };
}

export function createPartnerGraphqlTransport(config: {
  organizationId: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): PartnerGraphqlTransport {
  if (
    !/^[0-9]+$/.test(config.organizationId) ||
    !isCredentialText(config.accessToken) ||
    (config.timeoutMs !== undefined &&
      (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 30_000))
  )
    throw new PartnerSubscriptionError('invalid_request');
  const fetchImpl = config.fetchImpl ?? fetch;
  return {
    async query(input) {
      if (
        !QUERIES.includes(input.query) ||
        !/^gid:\/\/shopify\/App\/[0-9]+$/.test(input.variables.appId) ||
        !/^gid:\/\/shopify\/Shop\/[0-9]+$/.test(input.variables.shopId)
      )
        throw new PartnerSubscriptionError('invalid_request');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 8_000);
      try {
        const response = await fetchImpl(
          `https://partners.shopify.com/${config.organizationId}/api/${PARTNER_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-shopify-access-token': config.accessToken },
            body: JSON.stringify(input),
            signal: controller.signal,
            redirect: 'error',
          },
        );
        if (!response.ok) await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403)
          throw new PartnerSubscriptionError('auth_or_permission');
        if (response.status === 429) throw new PartnerSubscriptionError('rate_limited');
        if (!response.ok)
          throw new PartnerSubscriptionError(
            transientStatus(response.status) ? 'provider_unavailable' : 'provider_error',
          );
        return await readBoundedBody(response);
      } catch (error) {
        if (error instanceof PartnerSubscriptionError) throw error;
        throw new PartnerSubscriptionError('network_or_timeout');
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
