import {
  type PublishedConfigDto,
  PublishedConfigSchema,
  readSelectedStepIdentity,
  type SelectedProductSetup,
} from '@insignia/contracts';
import { validatePublishedConfig } from '@insignia/domain';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../client/database.js';
import { canonicalJson, revisionContentHash, sha256CanonicalJson } from '../hash/canonical.js';

/** The price of a method as one save set it. `by`: who saved it. */
export type MethodPrice = { methodId: string; amount: string; currency: string; by: string };
type Rules = Pick<PublishedConfigDto, 'pricingRules'>;

/**
 * What a method's price does to one version: `none` when the version offers nothing with the method, or in another
 * currency; `own` when it offers only prices of its own; otherwise the version with the price in every place that
 * inherits it. Only prices that are offered already change, so a size without one stays unavailable until the next
 * publish.
 */
export function withInheritedPrice<P extends Rules & { shopCurrency: string }>(
  published: P,
  setup: SelectedProductSetup,
  price: Pick<MethodPrice, 'methodId' | 'amount' | 'currency'>,
): 'none' | 'own' | { published: P; setup: SelectedProductSetup } {
  if (price.currency !== published.shopCurrency) return 'none';
  const next = structuredClone(setup);
  const inherited = new Set<string>();
  let offers = false;
  for (const local of next.product.methods) {
    const localId = local.id;
    const binding = next.methodBindings[localId];
    // A copy from before #1399 has no link: the method keeps its library id, and its prices are the product's own.
    if ((binding?.catalogMethodId ?? localId) !== price.methodId) continue;
    // One price for the whole method, or a price per size.
    const whole = local.pricing === 'fixed';
    const wholeInherits = whole && binding && binding.prices.default?.source !== 'product';
    for (const placement of next.product.views.flatMap((view) => view.placements)) {
      if (!placement.methodIds.includes(localId)) continue;
      const rules = published.pricingRules.flatMap(({ id, scope }) =>
        scope.kind === 'step' && scope.placementId === placement.id && scope.methodId === localId
          ? [{ id, stepId: scope.stepId }]
          : [],
      );
      const steps = rules.map((rule) => rule.stepId);
      for (const size of placement.sizes) {
        const step = readSelectedStepIdentity(placement.id, size.id, steps);
        const rule = rules.find((item) => item.stepId === step);
        if (!rule) continue;
        offers = true;
        const inherits = binding?.prices[JSON.stringify([placement.id, size.id])]?.source === 'catalog';
        if (!(whole ? wholeInherits : inherits)) continue;
        inherited.add(rule.id);
        // Also with one price for the whole method: the draft gets it here too, and the editor compares the two.
        if (inherits) size.prices[localId] = price.amount;
      }
    }
    for (const field of Object.values(binding?.prices ?? {}))
      if (field.source === 'catalog' && field.value !== '') field.value = price.amount;
    if (wholeInherits) local.amount = price.amount;
  }
  if (!inherited.size) return offers ? 'own' : 'none';
  return {
    setup: next,
    published: {
      ...published,
      pricingRules: published.pricingRules.map((rule) =>
        inherited.has(rule.id) && rule.rate.kind === 'fixed'
          ? { ...rule, rate: { ...rule.rate, amount: { ...rule.rate.amount, shopDecimal: price.amount } } }
          : rule,
      ),
    },
  };
}

/** Whether a draft holds nothing the version doesn't; which method version was seen last is no change of the product. */
export function sameSetup(draft: SelectedProductSetup, version: SelectedProductSetup): boolean {
  const facts = (setup: SelectedProductSetup) =>
    canonicalJson({
      ...setup,
      methodBindings: Object.fromEntries(
        Object.entries(setup.methodBindings).map(([id, binding]) => [id, { ...binding, observedVersion: '' }]),
      ),
    });
  return facts(draft) === facts(version);
}

/** Made before the shop's lock is taken: checking and hashing many versions takes seconds. */
export type PriceVersion = { configId: string; fromRevisionId: string; revisionId: string; json: string };

export function preparePriceVersion(
  shopId: string,
  version: Omit<PriceVersion, 'json'> & { published: object; presentation: unknown },
): PriceVersion {
  const { configId, fromRevisionId, revisionId, presentation } = version;
  const content = { ...version.published, revisionId };
  const hash = revisionContentHash(content);
  const value = validatePublishedConfig(PublishedConfigSchema.parse({ ...content, revisionContentHash: hash }));
  if (value.shopId !== shopId) throw new Error('Price version identity mismatch');
  const presentation_hash = sha256CanonicalJson(presentation);
  const json = JSON.stringify({
    config: configId,
    source: fromRevisionId,
    id: revisionId,
    value,
    hash,
    presentation,
    presentation_hash,
  });
  return { configId, fromRevisionId, revisionId, json };
}

/**
 * Puts a new version live that has the live version's photos, areas and Shopify fields and other prices. The fields hold
 * no price, so nothing is written to Shopify: the version gets a publication of its own that carries over what the live
 * publication wrote and read back. Its projection still names that publication's number, which is what Shopify shows.
 */
export async function createLivePriceVersions(
  tx: Transaction<Database>,
  shopId: string,
  createdByRef: string,
  versions: readonly (PriceVersion & { sourceDraftVersion: string })[],
): Promise<void> {
  if (!versions.length) return;
  const full = `[${versions.map((version) => version.json).join()}]`;
  const ids = JSON.stringify(
    versions.map((version) => ({
      config: version.configId,
      source: version.fromRevisionId,
      id: version.revisionId,
      draft: version.sourceDraftVersion,
    })),
  );
  const map = sql`jsonb_to_recordset(${ids}::jsonb) AS v(config text, source text, id text, draft bigint)`;
  // A new price is no publish: `created_at` stays the moment the product was published, which decides what a plan
  // includes (included-products.ts).
  const inserted = await sql`INSERT INTO config_revisions
      (shop_id,config_id,revision_id,schema_version,published_value,content_hash,created_by_ref,created_at)
    SELECT ${shopId},v.config,v.id,'m2-published-config-v1',v.value,v.hash,${createdByRef},r.created_at
    FROM jsonb_to_recordset(${full}::jsonb) AS v(config text, source text, id text, value jsonb, hash text)
    JOIN config_revisions r ON r.shop_id=${shopId} AND r.revision_id=v.source`.execute(tx);
  if (inserted.numAffectedRows !== BigInt(versions.length)) throw new Error('Price versions incomplete');
  await sql`INSERT INTO config_revision_geometry (shop_id,config_id,revision_id,schema_version,mode,geometry_value,content_hash)
    SELECT g.shop_id,g.config_id,v.id,g.schema_version,g.mode,g.geometry_value,g.content_hash
    FROM ${map} JOIN config_revision_geometry g ON g.shop_id=${shopId} AND g.revision_id=v.source`.execute(tx);
  await sql`INSERT INTO config_revision_presentation (shop_id,config_id,revision_id,schema_version,presentation_value,
      content_hash,source_draft_version,source_installation_generation)
    SELECT p.shop_id,p.config_id,v.id,p.schema_version,v.presentation,v.presentation_hash,d.draft,p.source_installation_generation
    FROM jsonb_to_recordset(${full}::jsonb) AS v(source text, id text, presentation jsonb, presentation_hash text)
    JOIN jsonb_to_recordset(${ids}::jsonb) AS d(id text, draft bigint) ON d.id=v.id
    JOIN config_revision_presentation p ON p.shop_id=${shopId} AND p.revision_id=v.source`.execute(tx);
  await sql`INSERT INTO config_revision_preview_assets
      (shop_id,config_id,revision_id,installation_generation,product_id,image_revision_id,asset_id)
    SELECT a.shop_id,a.config_id,v.id,a.installation_generation,a.product_id,a.image_revision_id,a.asset_id
    FROM ${map} JOIN config_revision_preview_assets a ON a.shop_id=${shopId} AND a.revision_id=v.source
    ORDER BY a.asset_id`.execute(tx);
  await sql`INSERT INTO publication_operations (shop_id,config_id,operation_id,revision_id,installation_generation,
      operation_sequence,expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,
      observed_projection,observed_projection_digest,activated_at)
    SELECT o.shop_id,o.config_id,v.id,v.id,o.installation_generation,c.publication_sequence+1,o.expected_projection,
      o.expected_projection_digest,'activated',clock_timestamp(),o.observed_at,o.observed_projection,
      o.observed_projection_digest,clock_timestamp()
    FROM ${map} JOIN product_configs c ON c.shop_id=${shopId} AND c.config_id=v.config AND c.effective_revision_id=v.source
    JOIN publication_operations o ON o.shop_id=c.shop_id AND o.config_id=c.config_id
      AND o.operation_id=c.effective_operation_id`.execute(tx);
  // The support mark of a live version whose Shopify fields drifted (`last_observed`) stays with the product.
  await sql`INSERT INTO m4_publication_progress (shop_id,config_id,operation_id,phase,mode,prior_mode,last_observed,
      last_observed_at,activation_evidence)
    SELECT m.shop_id,m.config_id,v.id,'active',m.mode,m.mode,m.last_observed,m.last_observed_at,m.activation_evidence
    FROM ${map} JOIN product_configs c ON c.shop_id=${shopId} AND c.config_id=v.config
    JOIN m4_publication_progress m ON m.shop_id=c.shop_id AND m.config_id=c.config_id
      AND m.operation_id=c.effective_operation_id`.execute(tx);
  const activated = await sql`UPDATE product_configs c SET publication_sequence=c.publication_sequence+1,
      effective_revision_id=v.id,effective_operation_id=v.id,updated_at=now()
    FROM ${map} WHERE c.shop_id=${shopId} AND c.config_id=v.config AND c.effective_revision_id=v.source`.execute(tx);
  if (activated.numAffectedRows !== BigInt(versions.length)) throw new Error('Price versions not activated');
  // The request that made the live version live stays the current one. A later request that never started stays, too.
  await sql`UPDATE m5_current_publication_pointer q SET revision_id=v.id,source_draft_version=v.draft,updated_at=now()
    FROM ${map} WHERE q.shop_id=${shopId} AND q.config_id=v.config AND q.revision_id=v.source`.execute(tx);
}
