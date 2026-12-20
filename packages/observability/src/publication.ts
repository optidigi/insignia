import { REJECTION_CODE } from './admin.js';
import { UUID } from './errors.js';
import type { RuntimeLogDetails } from './events.js';

/** A new store's checkout Functions: created without blocking, waiting, turned to blocking, or not. */
export const FUNCTION_BLOCKING_STAGES = [
  'CREATED_NON_BLOCKING',
  'WAITING',
  'PROMOTED',
  'STOPPED',
  'OWNER_ACTION_REQUIRED',
] as const;
export type FunctionBlockingStage = (typeof FUNCTION_BLOCKING_STAGES)[number];
export const PUBLICATION_ABANDONMENT_OUTCOMES = [
  'restored',
  'flagged',
  'not_dispatched',
  'ambiguous',
  'conflict',
  'skipped',
  'finalized',
] as const;
export type PublicationAbandonmentOutcome = (typeof PUBLICATION_ABANDONMENT_OUTCOMES)[number];
const PUBLICATION_ABANDONMENT_REASONS = [
  'fields_written',
  'release_wait_after_writes',
  'acquisition_unsettled',
  'hold_not_owned',
  'installation_changed',
  'restoration_stopped',
  'product_changed',
  'claim_fenced',
  'claim_unsettled',
  'restore_ambiguous',
  'restore_conflict',
  'not_quiet',
  'superseded',
  'not_candidate',
  'observation_unavailable',
  'observation_empty',
  'credential_unavailable',
  'claim_in_flight',
] as const;
export type PublicationAbandonmentReason = (typeof PUBLICATION_ABANDONMENT_REASONS)[number];

export type PublicationDrainDiagnostic = {
  publications: number;
  durationMs: number;
  outcome: 'finished' | 'cut_off';
};

export function drainDetails(input: RuntimeLogDetails) {
  const drain = input.publicationDrain;
  if (
    !drain ||
    !Number.isSafeInteger(drain.publications) ||
    drain.publications < 1 ||
    !Number.isSafeInteger(drain.durationMs) ||
    drain.durationMs < 0 ||
    !['finished', 'cut_off'].includes(drain.outcome)
  )
    throw new Error('Invalid publication drain diagnostic');
  return { publications: drain.publications, durationMs: drain.durationMs, outcome: drain.outcome };
}
export function functionBlockingDetails(input: RuntimeLogDetails) {
  if (!FUNCTION_BLOCKING_STAGES.includes(input.functionBlockingStage as FunctionBlockingStage))
    throw new Error('Invalid Function blocking diagnostic');
  const { correlationId } = input;
  if (correlationId !== undefined && (typeof correlationId !== 'string' || !UUID.test(correlationId)))
    throw new Error('Invalid Function blocking correlation');
  return {
    functionBlockingStage: input.functionBlockingStage,
    ...(correlationId === undefined ? {} : { correlationId }),
  };
}
export function preparationStoppedDetails(input: RuntimeLogDetails) {
  if (typeof input.preparationStage !== 'string' || !REJECTION_CODE.test(input.preparationStage))
    throw new Error('Invalid publication preparation diagnostic');
  return { preparationStage: input.preparationStage };
}
export function abandonmentDetails(input: RuntimeLogDetails) {
  const id = /^[A-Za-z0-9_-]{1,128}$/;
  if (
    typeof input.shopId !== 'string' ||
    !id.test(input.shopId) ||
    typeof input.configId !== 'string' ||
    !id.test(input.configId) ||
    typeof input.operationId !== 'string' ||
    !id.test(input.operationId) ||
    !PUBLICATION_ABANDONMENT_OUTCOMES.includes(input.outcome!) ||
    !Array.isArray(input.reasons) ||
    input.reasons.length > 8 ||
    !input.reasons.every((reason) => PUBLICATION_ABANDONMENT_REASONS.includes(reason))
  )
    throw new Error('Invalid publication abandonment diagnostic');
  return {
    shopId: input.shopId,
    configId: input.configId,
    operationId: input.operationId,
    outcome: input.outcome,
    reasons: [...input.reasons],
  };
}
