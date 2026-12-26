import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import { readGeometry } from '../../../../../frontend/admin/examples/admin/support/merchant-draft.mts';
import type { ConfigView } from '../../../src/shared/admin-view.js';
import { required } from './fixtures.mts';

export { readGeometry };

type LabelMaps = NonNullable<MerchantDraft['labels']>;
export type FixtureDraft = Omit<MerchantDraft, 'geometry' | 'labels'> & {
  geometry: GeometryV1;
  labels: LabelMaps & Required<Pick<LabelMaps, 'methods' | 'placements' | 'steps' | 'views' | 'options' | 'values'>>;
};
export function readFixtureDraft(value: unknown): FixtureDraft {
  const draft = MerchantDraftSchema.parse(value),
    labels = required(draft.labels);
  return {
    ...draft,
    geometry: readGeometry(draft.geometry),
    labels: {
      ...labels,
      methods: required(labels.methods),
      placements: required(labels.placements),
      steps: required(labels.steps),
      views: required(labels.views),
      options: required(labels.options),
      values: required(labels.values),
    },
  };
}
export function readConfig(view: ConfigView) {
  const config = required(view.config);
  return { ...config, draft: readFixtureDraft(config.draft) };
}
