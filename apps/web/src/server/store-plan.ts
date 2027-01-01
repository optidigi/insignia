import type { UsagePlan } from '@insignia/contracts';
import { createDurableCore, type DurableCore, reportPoolClientErrors } from '@insignia/database';
import { databasePoolErrorReporter, type TrackUsage } from '@insignia/observability';
import {
  type ActiveSubscriptionSnapshot,
  createActiveSubscriptionClient,
  createPartnerGraphqlTransport,
  readUninstallReason,
  type SubscriptionItem,
} from '@insignia/shopify';
import { Pool } from 'pg';
import { webObservability } from './observability.ts';
import { askUninstallReason } from './uninstall-reason.ts';
import { webUsage } from './usage.ts';

const plans: ReadonlyMap<string, UsagePlan> = new Map([
  ['insignia-free', 'free'],
  ['insignia-standard', 'standard'],
  ['insignia-pro', 'pro'],
]);

const LOOK_EVERY_MS = 30_000;

/** Free: a price of zero, or a full discount without an end. A trial of a paid plan isn't. */
export function costsMoney({ price, discount }: Pick<SubscriptionItem, 'price' | 'discount'>): boolean {
  const amounts =
    price.kind === 'flat'
      ? [price.amount]
      : price.tiers.flatMap(({ amount, amountPerUnit }) => [amount, amountPerUnit]);
  if (amounts.every((amount) => Number(amount) === 0)) return false;
  if (!discount || discount.discountEndsAt || discount.originalDiscountCycles || discount.remainingDiscountCycles)
    return true;
  // Shopify doesn't document whether all of it is 1 or 100.
  const all = discount.percentage !== null && [1, 100].includes(Number(discount.percentage));
  return !(all || (price.kind === 'flat' && Number(discount.amount ?? 0) >= Number(price.amount)));
}

/** When a store that pays stops doing so: it cancelled, or chose Free for its next period. */
export function stopsPayingAt(
  answer: Pick<
    ActiveSubscriptionSnapshot,
    'cancelAtEndOfCycle' | 'currentBillingCycle' | 'pendingUpdate' | 'trialEndsAt'
  >,
): string | null {
  const ends =
    answer.cancelAtEndOfCycle || answer.pendingUpdate?.itemHandles.every((handle) => plans.get(handle) === 'free');
  return ends ? (answer.currentBillingCycle?.endTime ?? answer.trialEndsAt) : null;
}

/** Keeps the plan of a new answer from Shopify, unless it names none of ours. The caller doesn't wait for it. */
export async function keepStorePlan(
  core: { storePlans: Pick<DurableCore['storePlans'], 'see'> },
  track: TrackUsage | undefined,
  shopId: string,
  answer: Pick<ActiveSubscriptionSnapshot, 'active' | 'items' | 'observedAt'> & Parameters<typeof stopsPayingAt>[0],
): Promise<void> {
  try {
    const item = answer.items.length === 1 ? answer.items[0] : undefined;
    const plan = answer.active ? plans.get(item?.handle ?? '') : 'none';
    if (!plan) return;
    const paid = answer.active && item !== undefined && costsMoney(item);
    const stopsAt = paid ? stopsPayingAt(answer) : null;
    const from = await core.storePlans.see(shopId, { plan, paid, stopsAt }, answer.observedAt);
    if (from) track?.({ shopId }, 'plan_changed', { from, to: plan });
  } catch {
    webObservability.logger.warn('store_plan_not_saved', { shopId });
  }
}

/** Asks Shopify again for the plan of one store that nobody asked about for a day. */
export async function lookAtStorePlan(
  core: Pick<DurableCore, 'storePlans'>,
  read: (shopGid: string) => Promise<ActiveSubscriptionSnapshot>,
  track: TrackUsage | undefined,
): Promise<void> {
  let shopId: string | undefined;
  try {
    const store = await core.storePlans.claimLook();
    if (!store) return;
    shopId = store.shopId;
    await keepStorePlan(core, track, shopId, await read(store.shopGid));
  } catch {
    webObservability.logger.warn('store_plan_not_saved', shopId ? { shopId } : {});
  }
}

/**
 * One store every 30 seconds, and one that left, so Shopify's limit of 4 requests a second stays free for shoppers. It has
 * its own single connection and only refreshes what the dashboard shows.
 */
export function startStorePlanLooks(env: NodeJS.ProcessEnv): void {
  const { DATABASE_URL, INSIGNIA_SHOPIFY_APP_ID, INSIGNIA_PARTNER_ORGANIZATION_ID, INSIGNIA_PARTNER_ACCESS_TOKEN } =
    env;
  if (!DATABASE_URL || !INSIGNIA_SHOPIFY_APP_ID || !INSIGNIA_PARTNER_ORGANIZATION_ID || !INSIGNIA_PARTNER_ACCESS_TOKEN)
    return;
  let transport: ReturnType<typeof createPartnerGraphqlTransport>;
  try {
    transport = createPartnerGraphqlTransport({
      organizationId: INSIGNIA_PARTNER_ORGANIZATION_ID,
      accessToken: INSIGNIA_PARTNER_ACCESS_TOKEN,
    });
  } catch {
    // A malformed setting must not stop web.
    webObservability.logger.warn('store_plan_not_saved');
    return;
  }
  const core = createDurableCore(
    reportPoolClientErrors(
      new Pool({ connectionString: DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, query_timeout: 5000 }),
      databasePoolErrorReporter(webObservability.logger, 'web-plans'),
    ),
  );
  const appId = `gid://shopify/App/${INSIGNIA_SHOPIFY_APP_ID}`;
  const partner = createActiveSubscriptionClient({ transport });
  setInterval(async () => {
    await lookAtStorePlan(
      core,
      (shopId) => partner.read({ appId, shopId }),
      webUsage.enabled ? webUsage.track : undefined,
    );
    await askUninstallReason(core, (shopId, since) => readUninstallReason(transport, { appId, shopId, since }));
  }, LOOK_EVERY_MS).unref();
}
