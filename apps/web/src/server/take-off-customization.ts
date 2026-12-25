import { PublishedConfigSchema } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import { GEOMETRY_VERSION } from '@insignia/visualizer/geometry';

/**
 * The live version again, so no later edit, plan or currency change can hold it back. `optional`
 * lets the product be bought plain while signed lines in carts stay valid.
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
    presentation: { version: 'm5-presentation-v1' as const, labels: {} },
  };
}
