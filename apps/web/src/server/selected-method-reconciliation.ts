import { setImmediate } from 'node:timers/promises';
import {
  MerchantDraftSchema,
  type MethodDraftBinding,
  type SelectedProductSetup,
  type VersionedMethodConfiguration,
} from '@insignia/contracts';
import {
  type ConfigRecord,
  type DurableCore,
  type DurableTransaction,
  type PreparedDrafts,
  sha256CanonicalJson,
} from '@insignia/database';
import { reconcileMethodBinding } from '@insignia/domain';
import { selectedProductDraft } from './selected-product.ts';

const cellKey = (placementId: string, sizeId: string) => JSON.stringify([placementId, sizeId]);

/** Apply catalogue changes only where explicit bindings prove inheritance. */
export function reconcileSelectedMethodSetup(
  source: SelectedProductSetup,
  methodId: string,
  current: VersionedMethodConfiguration | null,
  shopCurrency: string,
): SelectedProductSetup {
  const bindings: Record<string, MethodDraftBinding> = { ...source.methodBindings };
  const product = {
    ...source.product,
    methods: [...source.product.methods],
    views: source.product.views.map((view) => ({
      ...view,
      placements: view.placements.map((placement) => ({
        ...placement,
        sizes: placement.sizes.map((size) => ({ ...size, prices: { ...size.prices } })),
      })),
    })),
  };
  for (const [localId, previous] of Object.entries(bindings)) {
    if (previous.catalogMethodId !== methodId) continue;
    const priceCurrencyMatches =
      current === null ||
      current.currency === shopCurrency ||
      (current.currency === undefined && current.configuration.pricing === 'product');
    const binding = reconcileMethodBinding(previous, current, priceCurrencyMatches);
    bindings[localId] = binding;
    const index = product.methods.findIndex((method) => method.id === localId);
    const method = product.methods[index];
    if (!method) throw new Error('Method binding references a missing selected method');
    const cells = product.views.flatMap((view) =>
      view.placements
        .filter((placement) => placement.methodIds.includes(localId))
        .flatMap((placement) =>
          placement.sizes.map((size) => ({ placement, size, field: binding.prices[cellKey(placement.id, size.id)] })),
        ),
    );
    const explicitDefault = binding.prices.default?.source === 'product' ? binding.prices.default.value : null;
    const explicitPrice = cells.some((cell) => cell.field?.source === 'product');
    const retainPriceMode = !current || previous.review?.reason === 'deleted' || !priceCurrencyMatches;
    const pricing = retainPriceMode
      ? method.pricing
      : explicitDefault !== null && method.pricing === 'fixed'
        ? 'fixed'
        : current.configuration.pricing === 'fixed' && !explicitPrice
          ? 'fixed'
          : 'product';
    const amount =
      pricing === 'fixed'
        ? (explicitDefault ??
          binding.prices.default?.value ??
          (priceCurrencyMatches ? current?.configuration.amount : undefined) ??
          method.amount)
        : '';
    product.methods[index] = {
      ...method,
      name: binding.name.value,
      explanation: binding.explanation.value,
      translations: Object.fromEntries(
        Object.entries(binding.translations).map(([locale, fields]) => [
          locale,
          {
            ...(fields.name ? { name: fields.name.value } : {}),
            ...(fields.explanation ? { explanation: fields.explanation.value } : {}),
          },
        ]),
      ),
      pricing,
      amount,
    };
    // With one price of the product's own, a size added later still says "catalog", but no catalog price applies to it.
    const own = pricing === 'fixed' && explicitDefault !== null;
    for (const { size, field } of cells)
      if (field && !(own && field.source === 'catalog')) size.prices[localId] = field.value;
  }
  return { ...source, product, methodBindings: bindings };
}

/** What a saved method makes of every draft that uses it: the slow part, done before the shop's lock is taken. */
export async function prepareSelectedMethodDrafts(
  core: DurableCore,
  shopId: string,
  method: VersionedMethodConfiguration,
): Promise<PreparedDrafts> {
  const methodId = method.configuration.id;
  const prepared = new Map<string, PreparedDrafts extends ReadonlyMap<string, infer Draft> ? Draft : never>();
  for (const record of await core.transactions.run((tx) => core.configs.listSelectedForMethod(tx, shopId, methodId))) {
    await setImmediate();
    const draft = MerchantDraftSchema.parse(record.draftValue);
    if (!draft.selectedSetup) continue;
    const setup = reconcileSelectedMethodSetup(draft.selectedSetup, methodId, method, draft.shopCurrency);
    const same = JSON.stringify(setup) === JSON.stringify(draft.selectedSetup);
    prepared.set(record.configId, {
      fromVersion: record.draftVersion,
      draftVersion: same ? record.draftVersion : (BigInt(record.draftVersion) + 1n).toString(),
      setup,
      json: same ? null : JSON.stringify(selectedProductDraft(setup, draft)),
    });
  }
  return prepared;
}

/** Caller already holds the current tenant authorization lock; each affected draft is CAS-updated. */
export async function reconcileSelectedMethodDrafts(input: {
  core: DurableCore;
  transaction: DurableTransaction;
  shopId: string;
  methodId: string;
  current: VersionedMethodConfiguration | null;
  /** Only these products; without it every product that uses the method. */
  configIds?: readonly string[];
}) {
  const { core, transaction, shopId } = input;
  const records: ConfigRecord[] = [];
  if (!input.configIds)
    records.push(...(await core.configs.listSelectedForMethod(transaction, shopId, input.methodId, true)));
  for (const configId of input.configIds ?? []) {
    const record = await core.configs.getConfigForUpdate(transaction, shopId, configId);
    if (record) records.push(record);
  }
  for (const record of records) {
    const draft = MerchantDraftSchema.parse(record.draftValue);
    if (!draft.selectedSetup) continue;
    const setup = reconcileSelectedMethodSetup(draft.selectedSetup, input.methodId, input.current, draft.shopCurrency);
    if (JSON.stringify(setup) === JSON.stringify(draft.selectedSetup)) continue;
    const updated = await input.core.configs.updateDraft(input.transaction, {
      shopId: input.shopId,
      configId: record.configId,
      expectedVersion: record.draftVersion,
      schemaVersion: record.draftSchemaVersion,
      draftValue: selectedProductDraft(setup, draft),
    });
    if (updated.kind !== 'updated') throw new Error('Method propagation conflicted with a product draft');
  }
}

/** A retained snapshot cannot silently become an unbound legacy copy. */
export class SelectedMethodBindingContinuityError extends Error {
  constructor() {
    super('Configured Method inheritance metadata changed. Reload and review the draft.');
  }
}
class SelectedMethodReviewRequiredError extends Error {}

/** Normalize newly imported bindings against the current catalogue inside the draft command transaction. */
export async function reconcileIncomingSelectedSetup(
  core: DurableCore,
  transaction: DurableTransaction,
  actor: { tenantShopId: string },
  source: SelectedProductSetup,
  shopCurrency: string,
  previous?: SelectedProductSetup,
): Promise<SelectedProductSetup> {
  const retained = new Set(source.product.methods.map((method) => method.id));
  for (const [localId, binding] of Object.entries(previous?.methodBindings ?? {})) {
    if (!retained.has(localId)) continue; // Removing the snapshot is an explicit remove decision.
    const incoming = source.methodBindings[localId];
    if (!incoming || incoming.catalogMethodId !== binding.catalogMethodId)
      throw new SelectedMethodBindingContinuityError();
  }
  const catalog = new Map(
    (await core.methodCatalog.listConfigurations(transaction, actor.tenantShopId)).map((method) => [
      method.configuration.id,
      method,
    ]),
  );
  let setup = source;
  for (const [localId, binding] of Object.entries(source.methodBindings)) {
    if (
      binding.review?.reason === 'deleted' &&
      catalog.has(binding.catalogMethodId) &&
      previous?.methodBindings[localId]?.review?.reason !== 'deleted'
    )
      throw new SelectedMethodBindingContinuityError();
  }
  for (const methodId of new Set(Object.values(source.methodBindings).map((binding) => binding.catalogMethodId))) {
    const current = catalog.get(methodId) ?? null;
    const bindings = Object.values(source.methodBindings).filter((binding) => binding.catalogMethodId === methodId);
    if (
      current?.configuration.pricing === 'fixed' &&
      current.currency !== shopCurrency &&
      bindings.some((binding) => Object.values(binding.prices).some((field) => field.source === 'catalog'))
    )
      throw new SelectedMethodReviewRequiredError('Review Method prices in the current shop currency before saving.');
    setup = reconcileSelectedMethodSetup(setup, methodId, current, shopCurrency);
  }
  return setup;
}

/**
 * New publication must use current inherited facts, without changing its frozen candidate. A stored legacy
 * `unassigned` review is resolved, so it never makes a candidate stale.
 */
export async function selectedMethodPublicationIsCurrent(
  core: DurableCore,
  transaction: DurableTransaction,
  actor: { tenantShopId: string },
  source: SelectedProductSetup,
  shopCurrency: string,
): Promise<boolean> {
  const configured = new Set(
    source.product.views.flatMap((view) => view.placements.flatMap((placement) => placement.methodIds)),
  );
  const bindings = Object.entries(source.methodBindings)
    .filter(([id]) => configured.has(id))
    .map(([id, binding]): [string, MethodDraftBinding] => [
      id,
      binding.review?.reason === 'unassigned' ? { ...binding, review: null } : binding,
    ]);
  if (!bindings.length) return true;
  const candidate = { ...source, methodBindings: Object.fromEntries(bindings) };
  try {
    const reconciled = await reconcileIncomingSelectedSetup(
      core,
      transaction,
      actor,
      candidate,
      shopCurrency,
      candidate,
    );
    return sha256CanonicalJson(candidate) === sha256CanonicalJson(reconciled);
  } catch (error) {
    if (error instanceof SelectedMethodReviewRequiredError || error instanceof SelectedMethodBindingContinuityError)
      return false;
    throw error;
  }
}
