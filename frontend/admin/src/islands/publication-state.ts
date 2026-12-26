import type { ConfigView, PublicationState } from '../shared/admin-view.ts';

const publicationInProgress = new Set<PublicationState>(['PUBLISH_REQUESTED', 'REMOTE_PENDING']);

export const isMerchantPublicationContinuing = (state: PublicationState) => publicationInProgress.has(state);

export const isMerchantPublicationStopped = (publication: NonNullable<ConfigView['config']>['publication']) =>
  publication.quiet === true &&
  !!publication.requestKey &&
  !!publication.sourceDraftVersion &&
  isMerchantPublicationContinuing(publication.state);

/** Until the publish was seen quiet, its last recorded steps may be the refused request's own. */
export type ContinuedRefusal = 'refused' | 'quiet';
/** Null when the publish ended or runs again from another tab; `support` outlasts both. */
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

export const isMerchantPublicationSettledFailure = (state: PublicationState) =>
  state === 'FAILED' || state === 'CONFLICT';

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
