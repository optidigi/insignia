import type { ArtworkRecord, ArtworkStorage } from '@insignia/application';
import {
  attachPurchaseArtwork,
  ORDER_EDITED,
  orderedGroupVariants,
  orderPriceDiffers,
  type PurchaseArtworkUse,
  purchaseArtworkDownload,
  purchaseArtworkPreview,
  purchaseArtworkStorePreview,
  purchaseConversions,
} from '@insignia/application';
import { currencyExponent } from '@insignia/cart-authorization';
import {
  type MerchantPresentation,
  MerchantPresentationSchema,
  type PurchaseListQuery,
  PurchaseListQuerySchema,
  PurchaseStatisticsSchema,
  type PurchaseView,
  PurchaseViewSchema,
} from '@insignia/contracts';
import type { DurableCore, PurchaseRecord, PurchaseScope } from '@insignia/database';
import { parseShopifyMinor } from '@insignia/domain';
import type { OrderCharges } from '@insignia/shopify';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import type { OrderCard } from '../../../../../extensions/insignia-order-card/src/order-card.ts';
import type { AdminAuthenticationOptions } from '../admin/auth.js';
import type { AdminActor, OrderSummary } from '../admin/contracts.js';
import { scopeCustomerArtworkGeometry } from '../customer-artwork/presentation.ts';
import { buyerGeometry } from '../merchant-preview/geometry.ts';
import type { FrozenPreviewReader } from '../merchant-preview/read.ts';
import { orderCard, unrecordedOrderCard } from './order-card.ts';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const value = (input: unknown) => record(input).value ?? input;
function scope(actor: AdminActor): PurchaseScope {
  return { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration, kind: 'merchant' };
}
/** Order screens show the ordered variants only. The rest of a product with many variants would fill the answer. */
function orderedGeometry(geometry: GeometryV1, variants: readonly { variantId: string }[]): GeometryV1 {
  const ids = new Set(variants.map(({ variantId }) => variantId.split('/').at(-1)));
  const ordered = ({ variantId }: { variantId: string }) => ids.has(variantId);
  return {
    ...geometry,
    views: geometry.views.map((view) => ({
      ...view,
      variantImages: view.variantImages.filter(ordered),
      placements: view.placements.map((placement) => ({
        ...placement,
        ...(placement.variantOverrides && { variantOverrides: placement.variantOverrides.filter(ordered) }),
      })),
    })),
  };
}
/** A vector file's width and height are drawing units, not pixels. */
function filePixels(manifest: ArtworkRecord['manifest'] | undefined) {
  if (!manifest || !['image/png', 'image/jpeg'].includes(manifest.mimeType)) return {};
  const { width, height } = manifest;
  return [width, height].every((edge) => Number.isSafeInteger(edge) && edge > 0) ? { pixels: { width, height } } : {};
}
/** The labels of a design, and of its setup only the product: an order without a Shopify title shows that one. */
function orderedPresentation({ version, labels, selectedSetup }: MerchantPresentation): MerchantPresentation {
  const { methods, placements, steps, views } = labels;
  return {
    version,
    labels: { methods, placements, steps, views },
    ...(selectedSetup && {
      selectedSetup: {
        version: selectedSetup.version,
        methodBindings: {},
        product: {
          id: selectedSetup.product.id,
          title: selectedSetup.product.title,
          images: [],
          methods: [],
          views: [],
        },
      },
    }),
  };
}
export type PurchaseServices = ReturnType<typeof createPurchaseServices>;
/** Absent when they don't add up to the total, such as with a tip, duties or cash rounding. */
function chargedAmounts(charged: OrderCharges | undefined, currency: string, exponent: number, total: string) {
  if (charged?.currency !== currency) return undefined;
  try {
    const minor = (amount: string) => parseShopifyMinor(amount, exponent);
    const items = charged.lines.reduce((sum, line) => sum + minor(line.unitPrice) * BigInt(line.quantity), 0n);
    const [discount, shipping, tax] = [minor(charged.discount), minor(charged.shipping), minor(charged.tax ?? '0')];
    if (items - discount + shipping + tax !== BigInt(total)) return undefined;
    return {
      itemsMinor: `${items}`,
      discountMinor: `${discount}`,
      shippingMinor: `${shipping}`,
      ...(charged.tax !== null && { taxMinor: `${tax}` }),
    };
  } catch {
    return undefined;
  }
}
/** Only composition roots supply provider authority. Browser input never selects a tenant or storage key. */
export function createPurchaseServices(input: {
  core: DurableCore;
  appOrigin: string;
  authenticate(request: Request, options?: AdminAuthenticationOptions): Promise<AdminActor | null>;
  assertCurrentAccess?: (actor: AdminActor) => Promise<void>;
  orderSummaries?: (actor: AdminActor, orderIds: string[]) => Promise<Record<string, OrderSummary>>;
  orderPresentation?: (
    actor: AdminActor,
    target: import('@insignia/shopify').OrderPresentationTarget,
  ) => Promise<import('@insignia/shopify').OrderPresentation | null>;
  orderCustomized?: (actor: AdminActor, orderId: string) => Promise<boolean | null>;
  timeZone?: (actor: AdminActor) => Promise<string>;
  storage?: Pick<ArtworkStorage, 'presignRead'>;
  previewImages?: FrozenPreviewReader;
  clock?: () => Date;
}) {
  const now = input.clock ?? (() => new Date());
  const store = input.core.purchases;
  function artworkPorts() {
    if (!input.storage) throw new Error('UNAVAILABLE');
    const { getAuthorizedArtwork, takeArtwork } = store;
    return { getAuthorizedArtwork, takeArtwork, storage: input.storage, clock: now };
  }
  async function currentAccess(actor: AdminActor) {
    try {
      if (actor.expiresAtMs <= now().getTime() || !actor.canReadOrders || !actor.canReadArtwork)
        throw new Error('Current merchant access required');
      await input.assertCurrentAccess?.(actor);
      if (actor.expiresAtMs <= now().getTime()) throw new Error('Current merchant access required');
    } catch {
      throw Object.assign(new Error('Current merchant access required'), { code: 'MERCHANT_REQUIRED' });
    }
  }
  async function view(
    actor: AdminActor,
    purchase: PurchaseRecord,
    summaries?: Record<string, OrderSummary>,
    options?: { deferArtworkAuthorization?: true; note?: boolean; pixels?: boolean },
  ): Promise<PurchaseView> {
    const lines = purchase.bindings.flatMap((b) => b.lines.map(({ lineIndex, ...line }) => line));
    const newest = purchase.observations[0];
    const edited = newest?.exception === ORDER_EDITED;
    const refunded = new Map<string, number>();
    // Not when the order no longer matches what was recorded: a unit added later and refunded would then count as one
    // that was recorded.
    const counted = newest?.exception ? [] : purchase.refunds;
    for (const { lineId, quantity } of counted.flatMap((refund) => refund.lines))
      refunded.set(lineId, (refunded.get(lineId) ?? 0) + quantity);
    let presentation: import('@insignia/shopify').OrderPresentation | null = null;
    /** Shopify answered without this order: it returns none older than 60 days to this app. */
    let notReturned = false;
    const { fulfillmentStatus, currentTotal } = summaries?.[purchase.orderId] ?? {};
    if (summaries)
      presentation = { orderName: summaries[purchase.orderId]?.name ?? null, edited: false, editedAt: null, lines: [] };
    if (!summaries && actor.canReadOrders && actor.expiresAtMs > now().getTime()) {
      try {
        const answer = await input.orderPresentation?.(actor, {
          orderId: purchase.orderId,
          lines,
          ...(options?.note && { note: true }),
        });
        notReturned = answer === null;
        presentation = answer ?? null;
      } catch {
        /* Optional labels never hide durable purchase/artwork. */
      }
    }
    const live = new Map(presentation?.lines.map((line) => [line.orderLineId, line.currentQuantity]));
    // The worker checked the lines of an edited order after its newest edit, by Shopify's clock or by ours.
    const editChecked =
      !!presentation?.editedAt &&
      !!newest &&
      Math.max(Date.parse(newest.sourceUpdatedAt), Date.parse(newest.observedAt)) >=
        Date.parse(presentation.editedAt) &&
      purchase.bindings.every((binding) => !binding.designPayload || orderedGroupVariants(binding));
    // A sheet needs Shopify's own word on what is left to make, now; only an order it no longer returns, without a known
    // edit, keeps the stored counts. The list makes no sheets and shows what was stored.
    const quantitiesUnread =
      !summaries &&
      lines.length > 0 &&
      (edited || (!newest?.exception && !notReturned)) &&
      (lines.some(({ orderLineId }) => typeof live.get(orderLineId) !== 'number') ||
        (edited ? !editChecked : presentation?.edited !== false));
    const editedQuantities = !edited
      ? null
      : summaries
        ? new Map(Object.entries(newest.currentQuantities ?? {}))
        : quantitiesUnread
          ? null
          : live;
    const quantityOf = (line: { orderLineId: string; quantity: number }) =>
      editedQuantities?.get(line.orderLineId) ?? line.quantity;
    // An edited order's counts leave refunded units out already.
    const refundedOf = (line: { orderLineId: string; quantity: number }) =>
      edited || newest?.exception
        ? 0
        : Math.min(
            line.quantity,
            Math.max(
              refunded.get(line.orderLineId) ?? 0,
              line.quantity - (live.get(line.orderLineId) ?? line.quantity),
            ),
          );
    const groups: PurchaseView['groups'] = [];
    const authorized = new Map<string, Awaited<ReturnType<typeof store.getAuthorizedArtwork>>>();
    const events = purchase.artworkEvents;
    // Artwork events key on the signed design position, including designs the order did not contain.
    let index = -1;
    for (const binding of purchase.bindings) {
      if (!binding.designPayload) continue;
      const ordered = orderedGroupVariants(binding);
      const countVariants = (count: typeof quantityOf) =>
        orderedGroupVariants({
          ...binding,
          lines: binding.lines.map((line) => ({ ...line, quantity: count(line) })),
        });
      const refundedVariants = countVariants(refundedOf);
      const editedVariants = editedQuantities && countVariants(quantityOf);
      for (const [position, { group: selected }] of binding.designPayload.request.groups.entries()) {
        index++;
        // Ordered lines are the production truth; a design with no ordered line is not shown.
        const variants = ordered ? (ordered[position] ?? []) : selected.variants;
        if (!variants.length) continue;
        const revision = binding.designPayload.revisions.find((r) => r.revisionId === selected.configRevisionId);
        let geometry: unknown | null = revision ? value(revision.geometry) : null;
        try {
          if (geometry) geometry = orderedGeometry(buyerGeometry(geometry as GeometryV1), variants);
        } catch {
          geometry = null;
        }
        const presentation = MerchantPresentationSchema.safeParse(revision ? value(revision.presentation) : null);
        const placements: PurchaseView['groups'][number]['placements'] = [];
        for (const placement of selected.design.placements) {
          const erasedVersion = Math.max(
            0,
            ...events.filter((e) => e.kind === 'ATTACH' && (e.erasedAt || e.assetId === null)).map((e) => e.version),
          );
          const latest = [...events]
            .reverse()
            .find(
              (e) =>
                e.kind === 'ATTACH' &&
                e.groupIndex === index &&
                e.placementId === placement.placementId &&
                e.version > erasedVersion &&
                !e.erasedAt,
            );
          const assetId =
            latest?.assetId ??
            (erasedVersion === 0 && placement.artwork.kind === 'revision' ? placement.artwork.revisionId : null);
          if (!options?.deferArtworkAuthorization && assetId && !authorized.has(assetId))
            authorized.set(
              assetId,
              await store.getAuthorizedArtwork(scope(actor), { purchaseId: purchase.purchaseId, assetId }),
            );
          const asset = assetId ? authorized.get(assetId) : null;
          placements.push({
            id: placement.placementId,
            methodId: placement.methodId,
            stepId: placement.stepId,
            ...(placement.position ? { position: { ...placement.position } } : {}),
            originalArtwork: placement.artwork,
            currentAssetId: assetId,
            currentExpiresAt: asset?.expiresAt.toISOString() ?? latest?.expiresAt ?? null,
            expired: !!assetId && (!asset || asset.expiresAt <= now()),
            ...(options?.pixels && filePixels(asset?.manifest)),
          });
        }
        groups.push({
          index,
          productId: selected.productId,
          configRevisionId: selected.configRevisionId,
          variants: variants.map((variant) => {
            const refundedQuantity = refundedVariants?.[position]?.find(
              ({ variantId }) => variantId === variant.variantId,
            )?.quantity;
            // A removed variant or design stays, so that people see it must not be made.
            const quantity = editedVariants
              ? (editedVariants[position]?.find(({ variantId }) => variantId === variant.variantId)?.quantity ?? 0)
              : variant.quantity;
            return { ...variant, quantity, ...(refundedQuantity && { refundedQuantity }) };
          }),
          placements,
          geometry,
          presentation: presentation.success ? orderedPresentation(presentation.data) : null,
          imageUrls:
            geometry && input.previewImages
              ? await input.previewImages(
                  // The order's own photos, which an earlier installation may have stored.
                  { ...scope(actor), installationGeneration: purchase.installationGeneration },
                  {
                    productId: selected.productId,
                    revisionId: selected.configRevisionId,
                    geometry: geometry as GeometryV1,
                    retainUntil: new Date(binding.payloadExpiresAt),
                  },
                )
              : {},
          payloadExpiresAt: binding.payloadExpiresAt,
        });
      }
    }
    const exponent = currencyExponent(purchase.currency);
    if (exponent === undefined) throw new Error('UNSUPPORTED_CURRENCY');
    const conversions = purchaseConversions(purchase.bindings);
    const charged = chargedAmounts(presentation?.charged, purchase.currency, exponent, purchase.originalTotalMinor);
    return PurchaseViewSchema.parse({
      version: 'm8-purchase-v1',
      purchaseId: purchase.purchaseId,
      orderId: purchase.orderId,
      // Designs outlive an uninstall, until the store is erased. Gone after it, before their own retention ended and
      // without a customer's request, they went with the uninstall.
      ...(purchase.bindings.length > 0 &&
      purchase.bindings.every(
        ({ designPayload, payloadExpiresAt, erasedAt, installationEndedAt, erasedForCustomer }) =>
          !designPayload &&
          !erasedForCustomer &&
          installationEndedAt &&
          new Date(payloadExpiresAt) > now() &&
          (!erasedAt || new Date(erasedAt) >= new Date(installationEndedAt)),
      )
        ? { erasedByUninstall: true }
        : {}),
      // A design stored with its order is kept for almost six months from its collection. The deadline of a design in a
      // cart, at most 97 days from it, therefore says that the design was gone before the order was matched.
      ...(purchase.bindings.length > 0 &&
      purchase.bindings.every(
        ({ designPayload, payloadCollectedAt, payloadExpiresAt, erasedForCustomer }) =>
          !designPayload &&
          !erasedForCustomer &&
          +new Date(payloadExpiresAt) < +new Date(payloadCollectedAt) + 135 * 86_400_000,
      )
        ? { recordedWithoutDesign: true }
        : {}),
      ...(orderPriceDiffers(purchase.bindings) && { priceDiffers: true }),
      ...(purchase.beingMatched && { beingMatched: true }),
      orderName: presentation?.orderName ?? null,
      orderCreatedAt: purchase.orderCreatedAt,
      isTest: purchase.isTest,
      currency: purchase.currency,
      exponent,
      originalTotalMinor: purchase.originalTotalMinor,
      ...(charged && { charged }),
      ...(currentTotal?.currency === purchase.currency && { currentTotalMinor: currentTotal.minor }),
      firstPaidAt: purchase.firstPaidAt,
      financialStatus: newest?.financialStatus ?? 'UNKNOWN',
      ...(fulfillmentStatus && { fulfillmentStatus }),
      cancelledAt: newest?.cancelledAt ?? null,
      // Review state is the newest observation's verdict (observations arrive newest first). Each
      // observation re-checks the whole order against what was recorded at creation, so lasting problems
      // (edits, missing markers, unreconciled payments) are re-flagged by every later observation, while
      // a problem a later observation no longer finds, such as a payment fact fixed by #539, clears.
      exceptions: newest?.exception && !edited ? [newest.exception] : [],
      // Also when Shopify knows of an edit that was not checked yet: the counts are outdated then.
      ...(!summaries &&
        (edited || (quantitiesUnread && presentation?.edited)) && {
          orderEditedAt: quantitiesUnread ? null : (presentation?.editedAt ?? null),
        }),
      ...(quantitiesUnread && { quantitiesUnread }),
      ...(options?.note && { orderNote: presentation?.note ?? null }),
      canUploadArtwork: actor.canUploadArtwork,
      canShareCustomerArtwork:
        actor.canUploadArtwork &&
        // A customer link belongs to one installation. The merchant can still replace the artwork.
        purchase.installationGeneration === actor.installationGeneration &&
        groups.some((group) =>
          group.placements.some(
            (placement) => placement.originalArtwork.kind === 'deferred' && !placement.currentAssetId,
          ),
        ) &&
        groups.every((group) => {
          if (
            !group.placements.some(
              (placement) => placement.originalArtwork.kind === 'deferred' && !placement.currentAssetId,
            )
          )
            return true;
          const geometry = group.geometry as GeometryV1 | null;
          if (!geometry) return false;
          try {
            const slots = group.placements
              .filter((placement) => placement.originalArtwork.kind === 'deferred' && !placement.currentAssetId)
              .map((placement) => ({
                groupIndex: group.index,
                placementId: placement.id,
                productId: group.productId,
                revisionId: group.configRevisionId,
                methodId: placement.methodId,
                stepId: placement.stepId,
              }));
            const scoped = scopeCustomerArtworkGeometry(
              geometry,
              {
                variants: group.variants.map(({ variantId, quantity }) => ({ variantId, quantity })),
                design: {
                  placements: group.placements.map((placement) => ({
                    placementId: placement.id,
                    methodId: placement.methodId,
                    stepId: placement.stepId,
                    artwork: placement.originalArtwork,
                    ...(placement.position ? { position: placement.position } : {}),
                  })),
                },
              },
              slots,
            );
            return scoped.geometry.views.length > 0;
          } catch {
            return false;
          }
        }),
      artworkVersion: purchase.artworkVersion,
      artworkState: purchase.artworkState,
      refunds: purchase.refunds,
      lines: lines.map((line) => {
        const label = presentation?.lines.find((item) => item.orderLineId === line.orderLineId);
        const refundedQuantity = refundedOf(line);
        return {
          ...line,
          quantity: quantityOf(line),
          ...(refundedQuantity && { refundedQuantity }),
          title: label?.title ?? null,
          variantTitle: label?.variantTitle ?? null,
        };
      }),
      ...(conversions.length && { conversions }),
      groups,
      artworkEvents: events,
    });
  }
  return {
    appOrigin: input.appOrigin,
    authenticate: input.authenticate,
    async privacyRequests(actor: AdminActor, after: string | null = null) {
      return { items: await input.core.customerPrivacy.listDataRequests(scope(actor), after) };
    },
    privacyRequest: (actor: AdminActor, inboxId: string) =>
      input.core.customerPrivacy.readDataRequest(scope(actor), inboxId),
    privacyOrder: (actor: AdminActor, inboxId: string, purchaseId: string, setId: string | null = null) =>
      input.core.customerPrivacy.exportOrder(scope(actor), inboxId, purchaseId, setId),
    async list(actor: AdminActor, query: { limit: number; before: string | null } & Partial<PurchaseListQuery>) {
      query = PurchaseListQuerySchema.parse(query);
      await currentAccess(actor);
      if (query.q?.trim()) {
        const missing = await store.missingOrderNames(scope(actor), 100);
        if (missing.length) {
          if (!input.orderSummaries) throw new Error('SEARCH_UNAVAILABLE');
          const observed = await input.orderSummaries(actor, missing);
          await currentAccess(actor);
          await store.rememberOrderNames(
            scope(actor),
            Object.fromEntries(missing.map((id) => [id, observed[id]?.name ?? null])),
          );
          if ((await store.missingOrderNames(scope(actor), 1)).length) throw new Error('SEARCH_INCOMPLETE');
        }
      }
      const [{ purchases: page, nextCursor }, lookingForOrders] = await Promise.all([
        store.listPage(scope(actor), query),
        store.firstOrderReadPending(scope(actor)),
      ]);
      let summaries: Record<string, OrderSummary> = {};
      if (page.length > 0 && actor.canReadOrders && actor.expiresAtMs > now().getTime()) {
        try {
          summaries =
            (await input.orderSummaries?.(
              actor,
              page.map((row) => row.orderId),
            )) ?? {};
        } catch {
          /* Names and statuses are optional. */
        }
      }
      await currentAccess(actor);
      const items = await Promise.all(
        page.map((row) => view(actor, row, summaries, { deferArtworkAuthorization: true })),
      );
      const requested = new Map<string, Set<string>>();
      for (const item of items) {
        const ids = new Set(
          item.groups.flatMap((group) =>
            group.placements.flatMap((placement) => (placement.currentAssetId ? [placement.currentAssetId] : [])),
          ),
        );
        if (ids.size) requested.set(item.purchaseId, ids);
      }
      if (requested.size) {
        const expirations = await store.getAuthorizedArtworkExpirations(scope(actor), requested);
        for (const item of items) {
          const owned = expirations.get(item.purchaseId);
          if (!owned) continue;
          for (const group of item.groups)
            for (const placement of group.placements) {
              const expiresAt = placement.currentAssetId ? owned.get(placement.currentAssetId) : undefined;
              if (!expiresAt) continue;
              placement.currentExpiresAt = expiresAt.toISOString();
              placement.expired = expiresAt <= now();
            }
        }
      }
      await currentAccess(actor);
      return {
        version: 'm8-purchase-list-v1' as const,
        items,
        nextCursor,
        ...(input.timeZone ? { timeZone: await input.timeZone(actor) } : {}),
        ...(lookingForOrders && { lookingForOrders }),
      };
    },
    async statistics(actor: AdminActor) {
      await currentAccess(actor);
      if (!input.timeZone) throw new Error('STORE_CALENDAR_UNAVAILABLE');
      const timeZone = await input.timeZone(actor);
      try {
        new Intl.DateTimeFormat('en', { timeZone });
      } catch {
        throw new Error('STORE_CALENDAR_UNAVAILABLE');
      }
      const observedAt = now();
      const rows = await store.statistics(scope(actor), timeZone, observedAt);
      await currentAccess(actor);
      return PurchaseStatisticsSchema.parse({
        version: 'purchase-statistics-v1',
        timeZone,
        periodDays: 30,
        observedAt: observedAt.toISOString(),
        // Test orders count (owner, 18 November 2026), so an order's unknown test flag no longer withholds the totals.
        available: true,
        series: rows.map((row) => ({
          day: row.day,
          orders: row.orders,
          items: row.items,
          productIds: row.product_ids,
        })),
      });
    },
    /** `note` adds the customer's order note, for a production sheet; `pixels` the size of each current file. */
    async get(actor: AdminActor, id: string, options: { note?: boolean; pixels?: boolean } = {}) {
      await currentAccess(actor);
      const purchase = await store.get(scope(actor), id);
      const result = purchase ? await view(actor, purchase, undefined, options) : null;
      let timeZone: string | undefined;
      if (result && input.timeZone)
        try {
          timeZone = await input.timeZone(actor);
        } catch {
          /* The detail still reads; times then show in UTC, labelled. */
        }
      await currentAccess(actor);
      return result && timeZone ? { ...result, timeZone } : result;
    },
    /** What to make for a Shopify order, for the card on Shopify's order page; null for an order of another store. */
    async orderCard(actor: AdminActor, orderId: string, locale: string | null): Promise<OrderCard | null> {
      await currentAccess(actor);
      const purchase = await store.getByOrder(scope(actor), orderId);
      if (!purchase) {
        const customized = await input.orderCustomized?.(actor, orderId);
        if (customized === undefined) throw new Error('UNAVAILABLE');
        return customized === null ? null : unrecordedOrderCard(customized, locale);
      }
      const card = await orderCard(await view(actor, purchase), locale, async (assetId) => {
        const file = { purchaseId: purchase.purchaseId, assetId };
        // Looking at the card doesn't take the file: the shopper can still change it.
        return (await purchaseArtworkPreview(scope(actor), file, artworkPorts())).url;
      });
      await currentAccess(actor);
      return card;
    },
    async attach(
      actor: AdminActor,
      purchaseId: string,
      command: { expectedVersion: number; groupIndex: number; placementId: string; assetId: string },
    ) {
      const authority = scope(actor);
      const asset = await input.core.artwork.get(authority, command.assetId);
      if (!asset || asset.ownerKind !== 'merchant') throw new Error('ARTWORK_UNAVAILABLE');
      return attachPurchaseArtwork({ ...authority, ownerHash: asset.ownerHash }, { ...command, purchaseId }, store);
    },
    async download(
      actor: AdminActor,
      purchaseId: string,
      assetId: string,
      options: { name?: string | undefined } & PurchaseArtworkUse = {},
    ) {
      return purchaseArtworkDownload(scope(actor), { purchaseId, assetId, ...options }, artworkPorts());
    },
    async preview(
      actor: AdminActor,
      purchaseId: string,
      assetId: string,
      options: { sheet: boolean } & PurchaseArtworkUse,
    ) {
      return purchaseArtworkStorePreview(scope(actor), { purchaseId, assetId, ...options }, artworkPorts());
    },
  };
}
