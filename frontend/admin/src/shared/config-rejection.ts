import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import {
  CONFIG_REJECTION_CODES,
  type ConfigRejectionCode,
  PUBLICATION_PROBLEM_CODES,
  PUBLISH_ELIGIBILITY_CODES,
  type PublicationProblem,
} from '../../../../apps/web/src/shared/config-rejection.ts';
import type { ConfigView, PublicationState } from './admin-view.ts';

import { SUPPORT_EMAIL } from './help-links.ts';
import { storePreparingUntil, storeReadyTime } from './store-preparing.ts';

export { EDIT_PERMISSION_REQUIRED, SETUP_CHANGED } from '../../../../apps/web/src/shared/config-rejection.ts';

type Translate = AdminLocaleSnapshot['t'];

/**
 * A 422 from the product configuration route: the server read the request and refused it.
 * Retrying the same request is refused again, so this is never a lost or unconfirmed write.
 * `code` is null for a code this page does not know (for example from a newer server).
 */
export interface ConfigRejection {
  code: ConfigRejectionCode | null;
  /** The server's own reason: its first field issue when it lists one, else its message. */
  reason: string;
  /** The field the server named, when it named one. */
  path: string | null;
  /** STORE_PREPARING: when the store can publish again, as the server sent it. */
  readyAt?: string;
  /** PUBLICATION_INCOMPLETE: the first problem's code and the names it mentions, when this page knows the code. */
  problem?: Omit<PublicationProblem, 'message'>;
}

/** These rejections come from state that moved after the draft was made: only a reload recovers. */
const needsReload = new Set<ConfigRejectionCode>([
  'SHOP_CURRENCY_CHANGED',
  'METHOD_LINKS_CHANGED',
  'PRODUCT_IDENTITY_CHANGED',
  'MEDIA_URL_NOT_CANONICAL',
  'INSTALLATION_CHANGED',
]);

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Reads the error the request boundary throws for a non-OK response (status, code, validationIssues). */
export function configRejectionFrom(error: unknown): ConfigRejection | null {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) return null;
  const sent = 'code' in error ? text(error.code) : '';
  const issue = 'validationIssues' in error && Array.isArray(error.validationIssues) ? error.validationIssues[0] : null;
  const issueObject = issue && typeof issue === 'object' ? issue : {};
  return {
    code: CONFIG_REJECTION_CODES.find((code) => code === sent) ?? null,
    reason:
      ('message' in issueObject ? text(issueObject.message) : '') || ('message' in error ? text(error.message) : ''),
    path: ('path' in issueObject ? text(issueObject.path) : '') || null,
    ...('readyAt' in error && typeof error.readyAt === 'string' ? { readyAt: error.readyAt } : {}),
    ...publicationProblemFrom(issueObject),
  };
}

function publicationProblemFrom(issue: object): Pick<ConfigRejection, 'problem'> {
  const sent = 'code' in issue ? text(issue.code) : '';
  const code = PUBLICATION_PROBLEM_CODES.find((known) => known === sent);
  if (!code) return {};
  const groupName = 'groupName' in issue ? text(issue.groupName) : '';
  const viewName = 'viewName' in issue ? text(issue.viewName) : '';
  return { problem: { code, ...(groupName && viewName ? { groupName, viewName } : {}) } };
}

/** What is missing before a publish, in the merchant's language. */
function publicationProblemText(problem: NonNullable<ConfigRejection['problem']>, t: Translate): string {
  const names = { groupName: problem.groupName ?? '', viewName: problem.viewName ?? '' };
  switch (problem.code) {
    case 'product-identity-changed':
      return t('editor:placementWorkflowPreview.configRejection.productIdentityChanged');
    case 'variants-unavailable':
      return t('editor:placementWorkflowPreview.publicationProblems.variantsUnavailable');
    case 'variants-changed':
      return t('editor:placementWorkflowPreview.publicationProblems.variantsChanged');
    case 'media-not-owned':
      return t('editor:placementWorkflowPreview.publicationProblems.mediaNotOwned');
    case 'media-changed':
      return t('editor:placementWorkflowPreview.publicationProblems.mediaChanged');
    case 'upload-unavailable':
      return t('editor:placementWorkflowPreview.publicationProblems.uploadUnavailable');
    case 'required-mode':
      return t('editor:placementWorkflowPreview.publicationProblems.requiredMode');
    case 'capacity-exceeded':
      return t('editor:placementWorkflowPreview.realCapacityExceeded');
    case 'view-required':
      return t('editor:placementValidation.errors.viewRequired');
    case 'placement-required':
      return t('editor:placementValidation.errors.placementRequired');
    case 'variant-image-required':
      return problem.groupName
        ? t('editor:placementValidation.errors.variantImageRequired', names)
        : t('editor:placementValidation.errors.variantImageRequiredGeneric');
    case 'variant-alignment-review':
      return problem.groupName
        ? t('editor:placementValidation.errors.variantAlignmentReview', names)
        : t('editor:placementValidation.errors.variantAlignmentReviewGeneric');
    case 'method-review-required':
      return t('editor:placementWorkflowPreview.realReviewMethods');
    case 'image-required':
      return t('editor:placementWorkflowPreview.publicationProblems.imageRequired');
    case 'image-dimensions-changed':
      return t('editor:placementWorkflowPreview.publicationProblems.imageDimensionsChanged');
    case 'alignment-review':
      return t('editor:placementValidation.errors.alignmentReview');
    case 'placement-incomplete':
      return t('editor:placementWorkflowPreview.publicationProblems.placementIncomplete');
    case 'price-required':
      return t('editor:placementWorkflowPreview.publicationProblems.priceRequired');
    case 'movement-area-required':
      return t('editor:placementValidation.errors.movementAreaRequired');
    case 'setup-incomplete':
      return t('editor:placementWorkflowPreview.publicationProblems.setupIncomplete');
  }
}

/** The kind of item a draft field path points into; the raw path is internal and never shown. */
function invalidItem(path: string | null): 'view' | 'placement' | 'size' | 'method' | 'price' | 'other' {
  for (const part of (path ?? '').split('.').reverse()) {
    if (part === 'prices' || part === 'pricingRules' || part === 'amount') return 'price';
    if (part === 'sizes') return 'size';
    if (part === 'placements') return 'placement';
    if (part === 'views') return 'view';
    if (part === 'methods' || part === 'methodBindings') return 'method';
  }
  return 'other';
}

/** True when saving again cannot help until the merchant reloads the saved draft. */
export const configRejectionNeedsReload = (rejection: ConfigRejection): boolean =>
  rejection.code !== null && needsReload.has(rejection.code);

/** A new store getting ready is an expected wait (spec §6.2), shown as information; every other rejection is an error. */
export const configRejectionTone = (rejection: ConfigRejection): 'info' | 'critical' =>
  rejection.code === 'STORE_PREPARING' ? 'info' : 'critical';

/** Free's one live product is held by another product (from a refused publish, or the editor's publish eligibility).
 * `freeProductTitle` names that product when the server read it. */
export function freeProductTakenText(t: Translate, freeProductTitle?: string): string {
  return freeProductTitle
    ? t('editor:placementWorkflowPreview.configRejection.freeProductTaken', { productName: freeProductTitle })
    : t('editor:placementWorkflowPreview.configRejection.freeProductTakenUnnamed');
}

/** Merchant-readable wording for a rejection, rendered in the current language. `formatLocale` formats a
 * time the rejection names, in the merchant's own time zone. */
export function configRejectionText(rejection: ConfigRejection, t: Translate, formatLocale?: string): string {
  const generic = () => t('editor:placementWorkflowPreview.configRejection.generic', { email: SUPPORT_EMAIL });
  switch (rejection.code) {
    case 'DRAFT_SCHEMA_INVALID':
      return t(`editor:placementWorkflowPreview.configRejection.draftSchemaInvalid.${invalidItem(rejection.path)}`);
    case 'SETUP_CAPACITY_EXCEEDED':
      return t('editor:placementWorkflowPreview.realCapacityExceeded');
    case 'SETUP_MEDIA_NOT_OWNED':
      return t('editor:placementWorkflowPreview.configRejection.mediaNotOwned');
    case 'SETUP_SIZE_INVALID':
      return t('editor:placementWorkflowPreview.configRejection.sizeInvalid');
    case 'PRICE_AMOUNT_INVALID':
      return t('editor:placementWorkflowPreview.configRejection.priceAmountInvalid');
    case 'LEAN_PRICING_INVALID':
      return t('editor:placementWorkflowPreview.configRejection.leanPricingInvalid');
    case 'GEOMETRY_INVALID':
      return t('editor:placementWorkflowPreview.configRejection.geometryInvalid');
    case 'SHOP_CURRENCY_CHANGED':
      return t('editor:placementWorkflowPreview.configRejection.shopCurrencyChanged');
    case 'METHOD_LINKS_CHANGED':
      return t('editor:placementWorkflowPreview.configRejection.methodLinksChanged');
    case 'PRODUCT_IDENTITY_CHANGED':
      return t('editor:placementWorkflowPreview.configRejection.productIdentityChanged');
    case 'MEDIA_URL_NOT_CANONICAL':
      return t('editor:placementWorkflowPreview.configRejection.mediaUrlNotCanonical');
    case 'PUBLICATION_INCOMPLETE':
      return rejection.problem
        ? t('editor:placementWorkflowPreview.configRejection.publicationIncomplete', {
            problem: publicationProblemText(rejection.problem, t),
          })
        : t('editor:placementWorkflowPreview.configRejection.publicationIncompleteUnknown', { email: SUPPORT_EMAIL });
    case 'GIFT_CARD_UNSUPPORTED':
      return t('editor:placementWorkflowPreview.configRejection.giftCard');
    case 'METHOD_REVIEW_REQUIRED':
      return t('editor:placementWorkflowPreview.realReviewMethods');
    case 'PLAN_FEATURE_REQUIRED':
      return t('editor:placementWorkflowPreview.configRejection.planFeatureRequired');
    case 'LOGO_LATER_PLAN_REQUIRED':
      return t('editor:placementWorkflowPreview.configRejection.logoLaterPlanRequired');
    case 'FREE_PRODUCT_TAKEN':
      return freeProductTakenText(t);
    case 'PUBLICATION_UNAVAILABLE':
      return t('editor:placementWorkflowPreview.configRejection.publicationUnavailable');
    case 'STORE_PREPARING': {
      const readyAt = Date.parse(rejection.readyAt ?? '');
      if (!Number.isFinite(readyAt) || !formatLocale)
        return t('editor:placementWorkflowPreview.configRejection.storePreparing');
      return t(
        'editor:placementWorkflowPreview.configRejection.storePreparingAt',
        storeReadyTime(readyAt, formatLocale),
      );
    }
    case 'STORE_SETUP_INTERRUPTED':
      return t('editor:placementWorkflowPreview.configRejection.storeSetupInterrupted');
    case 'PUBLICATION_ANCHOR_CONFLICT':
      return t('editor:placementWorkflowPreview.configRejection.publicationAnchorConflict');
    case 'INSTALLATION_CHANGED':
      return t('editor:placementWorkflowPreview.configRejection.installationChanged');
    // Codes a merchant cannot act on by themselves, or that only a client defect can cause: the English server reason
    // would not help, so the text points to support.
    case 'IDEMPOTENCY_KEY_REQUIRED':
    case 'INVALID_COMMAND':
    case 'INVALID_RECONCILIATION_IDENTITY':
    case 'SETUP_IDENTITY_INVALID':
    case 'SETUP_METHOD_UNKNOWN':
    case 'SETUP_CURRENCY_UNSUPPORTED':
    case 'CONFIG_POLICY_INVALID':
    case 'LABEL_REFERENCE_INVALID':
    case 'DRAFT_INVALID':
    case 'REQUIRED_MODE_REQUIRED':
    case null:
      return generic();
    default: {
      const unhandled: never = rejection.code;
      return unhandled;
    }
  }
}

/**
 * A publish that stopped after its save because the saved product can't be published now, as the refusal the publish
 * request itself would get; null when only the general message fits. Free held elsewhere keeps its ways out. When the
 * server couldn't check the plan or currency, a new store's known wait is the reason to show; without one, the
 * merchant can publish again. Neither is an unconfirmed change (#1222).
 */
export function blockedPublicationRejection(
  view: Pick<ConfigView, 'config' | 'storePreparingUntil'>,
  now: number,
): ConfigRejection | null {
  const eligibility = view.config?.publishEligibility;
  const code = eligibility?.refusalCode ?? eligibility?.code;
  if (code !== 'FREE_PRODUCT_TAKEN' && code !== 'PUBLICATION_UNAVAILABLE') return null;
  const reason = eligibility?.reason ?? '';
  return code === 'PUBLICATION_UNAVAILABLE' && storePreparingUntil(view.storePreparingUntil, now) !== null
    ? { code: 'STORE_PREPARING', reason, path: null, readyAt: view.storePreparingUntil }
    : { code, reason, path: null };
}

/** What the editor read says about a product that cannot be published right now (`publishEligibility.refusalCode`), in the
 * merchant's language. The server's English `reason` is for logs and API clients and is never shown; a code this page
 * does not know (or none, from an older server) says so generally. */
export function publishBlockedText(code: string | undefined, t: Translate, freeProductTitle?: string): string {
  const email = { email: SUPPORT_EMAIL };
  const known = PUBLISH_ELIGIBILITY_CODES.find((candidate) => candidate === code);
  switch (known) {
    case 'FREE_PRODUCT_TAKEN':
      return freeProductTakenText(t, freeProductTitle);
    case 'PLAN_FEATURE_REQUIRED':
      return t('editor:placementWorkflowPreview.configRejection.planFeatureRequired');
    case 'LOGO_LATER_PLAN_REQUIRED':
      return t('editor:placementWorkflowPreview.configRejection.logoLaterPlanRequired');
    case 'PUBLICATION_UNAVAILABLE':
      return t('editor:placementWorkflowPreview.configRejection.publicationUnavailable');
    case 'REQUIRED_MODE_REQUIRED':
      return t('editor:placementWorkflowPreview.publicationProblems.requiredMode');
    case 'SHOP_CURRENCY_CHANGED':
      return t('editor:placementWorkflowPreview.configRejection.shopCurrencyChanged');
    case 'LEAN_PRICING_INVALID':
      return t('editor:placementWorkflowPreview.realHistoricalPricingReview');
    case 'GIFT_CARD_UNSUPPORTED':
      return t('editor:placementWorkflowPreview.configRejection.giftCard');
    case undefined:
      return t('editor:placementWorkflowPreview.publicationStatus.blockedUnknown', email);
    default: {
      const unhandled: never = known;
      return unhandled;
    }
  }
}

/** The line under the write-state banner about the product's publication: what its state means, else why Publish
 * is refused. Null when there is nothing to add. Both come from stable server states and codes, never from the
 * server's English reasons. A product waiting for support has its own notice, which says what to do. */
export function publicationDetailText(config: NonNullable<ConfigView['config']>, t: Translate): string | null {
  const state: PublicationState = config.publication.state;
  const email = { email: SUPPORT_EMAIL };
  switch (state) {
    case 'FAILED':
      return t('editor:placementWorkflowPreview.publicationStatus.failed');
    case 'REMOTE_READY_ACTIVATION_PENDING':
      return t('editor:placementWorkflowPreview.publicationStatus.activationPending');
    case 'CONFLICT':
    case 'OPERATOR_HOLD':
    case 'RESTORATION_CONFLICT':
      return t('editor:placementWorkflowPreview.publicationStatus.needsReview', email);
    case 'HOLD_NEEDS_SUPPORT':
      return null;
    default: {
      const { allowed, refusalCode, freeProductTitle } = config.publishEligibility;
      return allowed ? null : publishBlockedText(refusalCode, t, freeProductTitle);
    }
  }
}
