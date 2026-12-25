import { publicationEnded } from '@insignia/database';
import type { PublicationState } from '../../shared/admin-view.js';

/** What the admin shows for a product's newest publish or take-off. */
export function projectPublicationState(input: {
  phase: string | null;
  status?: string;
  unpreparedLapsed?: boolean;
  /** Whether a version of the product is live. */
  live: boolean;
}): PublicationState {
  const { phase, status = 'requested', unpreparedLapsed } = input;
  if (phase === null) return input.live ? 'ACTIVE' : 'DRAFT';
  if (phase === 'active') return 'ACTIVE';
  if (phase === 'conflict') return 'CONFLICT';
  if (publicationEnded({ phase, status, unpreparedLapsed })) return 'FAILED';
  if (phase === 'activation-pending') return 'ACTIVATION_WAITING_RELEASE';
  return phase === 'prepared' || phase === 'intent' ? 'PUBLISH_REQUESTED' : 'REMOTE_PENDING';
}
