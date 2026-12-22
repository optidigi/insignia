import { PublishedConfigSchema } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import { GEOMETRY_VERSION } from '@insignia/visualizer/geometry';

/**
 * What a take-off publishes: the content of the product's live version again, so nothing the merchant edited since,
 * no plan and no changed currency can hold it back. Its mode (`optional`) is what lets the product be bought plain
 * while signed lines already in carts stay valid (publication-flow.md). Null when the product has no live
 * customization: it was never published, or it was taken off already.
 */
export async function readLiveVersion(core: Pick<DurableCore, 'configs'>, shopId: string, revisionId: string | null) {
  if (!revisionId) return null;
  const [revision, geometry] = await Promise.all([
    core.configs.getValidatedPublishedRevision(shopId, revisionId),
    core.configs.getRevisionGeometry(shopId, revisionId),
  ]);
  if (!revision || !geometry) throw new Error('Live version unavailable');
  if (geometry.mode !== 'required') return null;
  const { revisionContentHash: _discard, ...content } = PublishedConfigSchema.parse(revision.publishedValue);
  return {
    revisionId,
    content,
    geometry: { version: GEOMETRY_VERSION, value: geometry.value },
    // The labels, the setup and its customer previews stay with the version shoppers saw; no page shows this one.
    presentation: { version: 'm5-presentation-v1' as const, labels: {} },
  };
}
