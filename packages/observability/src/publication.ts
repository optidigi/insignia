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
