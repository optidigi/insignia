import type { ConfigView, PublicationState } from '../shared/admin-view.ts';

const publicationInProgress = new Set<PublicationState>([
  'PUBLISH_REQUESTED',
  'REMOTE_PENDING',
  'REMOTE_READY_ACTIVATION_PENDING',
  'ACTIVATION_WAITING_RELEASE',
  'ACTIVATION_WAITING_HOLD',
  'HELD_ACTIVATION_PENDING',
  'ACTIVATED_RESTORATION_PENDING',
  // #466: blocks Publish and keeps polling until the product is back as it was.
  'ABANDONMENT_RESTORING',
]);

export const isMerchantPublicationContinuing = (state: PublicationState) => publicationInProgress.has(state);

/** #1161: a publish nobody runs any more, which anyone who may edit can continue by sending the same request again. */
export const isMerchantPublicationStopped = (publication: NonNullable<ConfigView['config']>['publication']) =>
  publication.quiet === true &&
  !!publication.requestKey &&
  !!publication.sourceDraftVersion &&
  isMerchantPublicationContinuing(publication.state) &&
  publication.state !== 'ABANDONMENT_RESTORING';

/** #1161: a refused Continue, and whether the publish was seen quiet since. Until then its last recorded steps may be
 * the refused request's own. */
export type ContinuedRefusal = 'refused' | 'quiet';
/** The refusal after a new read of its publish, or null when it no longer applies: the publish ended, is being
 * restored, or runs again from another tab. A `support` refusal also outlasts those, and the advice to publish again
 * after a restore. */
export function continuedRefusalAfter(
  refusal: ContinuedRefusal,
  publication: NonNullable<ConfigView['config']>['publication'],
  support: boolean,
): ContinuedRefusal | null {
  const { state } = publication;
  if (isMerchantPublicationStopped(publication)) return 'quiet';
  const continuing = isMerchantPublicationContinuing(state);
  if (support) return continuing || state === 'ABANDONED_RESTORED' ? refusal : null;
  return refusal === 'refused' && continuing && state !== 'ABANDONMENT_RESTORING' ? refusal : null;
}

export const isMerchantPublicationOperatorBlocked = (state: PublicationState) =>
  state === 'OPERATOR_HOLD' ||
  state === 'RESTORATION_CONFLICT' ||
  state === 'CONFLICT' ||
  state === 'HOLD_NEEDS_SUPPORT';

/** A request that ended without taking effect: a journaled publish request for it settles (is cleared).
 * #466: an abandoned request whose product was restored is settled too, and Publish stays allowed. */
export const isMerchantPublicationSettledFailure = (state: PublicationState) =>
  state === 'FAILED' || state === 'ABANDONED_RESTORED';

type PublicationNoticeKey =
  | 'publicationAbandonedRestored'
  | 'publicationAbandonmentRestoring'
  | 'publicationHoldNeedsSupport'
  | 'takeOff.undone'
  | 'takeOff.undoneCustomizable'
  | 'takeOff.restoring';
export type PublicationNotice = Readonly<{ key: PublicationNoticeKey; tone: 'info' | 'warning' | 'critical' }>;

/** #466: the editor's own banner for a server-projected abandoned-hold or support state. It is
 * separate from the write-state banner (save/publish failures, rejections, retry, reload), which
 * keeps every other state, including the existing review states. Null for every other state. `takingOff`: the request
 * was taking customization off; `stillCustomizable`: it was undone and shoppers can customize the product again. */
export function publicationNotice({
  state,
  takingOff,
  stillCustomizable,
}: {
  state: PublicationState;
  takingOff?: boolean;
  stillCustomizable?: boolean;
}): PublicationNotice | null {
  switch (state) {
    case 'ABANDONMENT_RESTORING':
      return { key: takingOff ? 'takeOff.restoring' : 'publicationAbandonmentRestoring', tone: 'info' };
    case 'ABANDONED_RESTORED':
      return {
        key: !takingOff
          ? 'publicationAbandonedRestored'
          : stillCustomizable
            ? 'takeOff.undoneCustomizable'
            : 'takeOff.undone',
        tone: 'warning',
      };
    case 'HOLD_NEEDS_SUPPORT':
      return { key: 'publicationHoldNeedsSupport', tone: 'critical' };
    default:
      return null;
  }
}
