import type { ConfigView, PublicationState } from '../shared/admin-view.ts';

const publicationInProgress = new Set<PublicationState>([
  'PUBLISH_REQUESTED',
  'REMOTE_PENDING',
  'ACTIVATION_WAITING_RELEASE',
]);

export const isMerchantPublicationContinuing = (state: PublicationState) => publicationInProgress.has(state);

/** #1161: a publish nobody runs any more, which anyone who may edit can continue by sending the same request again. */
export const isMerchantPublicationStopped = (publication: NonNullable<ConfigView['config']>['publication']) =>
  publication.quiet === true &&
  !!publication.requestKey &&
  !!publication.sourceDraftVersion &&
  isMerchantPublicationContinuing(publication.state);

/** #1161: a refused Continue, and whether the publish was seen quiet since. Until then its last recorded steps may be
 * the refused request's own. */
export type ContinuedRefusal = 'refused' | 'quiet';
/** The refusal after a new read of its publish, or null when it no longer applies: the publish ended or
 * runs again from another tab. A `support` refusal outlasts both. */
export function continuedRefusalAfter(
  refusal: ContinuedRefusal,
  publication: NonNullable<ConfigView['config']>['publication'],
  support: boolean,
): ContinuedRefusal | null {
  const { state } = publication;
  if (isMerchantPublicationStopped(publication)) return 'quiet';
  const continuing = isMerchantPublicationContinuing(state);
  if (support) return continuing || isMerchantPublicationSettledFailure(state) ? refusal : null;
  return refusal === 'refused' && continuing ? refusal : null;
}

/** A request that ended without taking effect: it is settled, and the merchant may send a new one. */
export const isMerchantPublicationSettledFailure = (state: PublicationState) =>
  state === 'FAILED' || state === 'CONFLICT';

/** What the editor says about a publish or take-off that ended without taking effect; null for every other state. */
export function publicationNotice({
  state,
  takingOff,
}: {
  state: PublicationState;
  takingOff?: boolean;
}): 'takeOff.ended' | 'publicationEnded' | 'publicationFieldsChanged' | null {
  if (state === 'CONFLICT') return 'publicationFieldsChanged';
  if (state !== 'FAILED') return null;
  return takingOff ? 'takeOff.ended' : 'publicationEnded';
}
