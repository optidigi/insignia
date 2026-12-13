import { randomUUID } from 'node:crypto';
import {
  PUBLICATION_CALL_KINDS,
  type PublicationCallKind,
  type PublicationTimingDiagnostic,
  type PublicationTimingStage,
} from '@insignia/observability';
import { createRequestTiming } from './request-timing.ts';

const timing = createRequestTiming<PublicationTimingStage, PublicationCallKind>(PUBLICATION_CALL_KINDS);

/** Times one publish request. `publicationStage` calls made while `run` is pending (in any of its
 * async continuations) become its spans; the summary is handed to `report` once `run` settles.
 * Timing never changes the request: its result or error is returned unchanged, and a throwing
 * `report` is ignored. */
export function timePublication<T>(
  run: () => Promise<T>,
  summarize: (result: { value: T } | { error: unknown }) => Pick<PublicationTimingDiagnostic, 'outcome' | 'state'>,
  report: ((timing: PublicationTimingDiagnostic) => void) | undefined,
  now?: () => number,
): Promise<T> {
  return timing.time(
    run,
    report && ((settled, summary) => report({ correlationId: randomUUID(), ...summarize(settled), ...summary })),
    now,
  );
}

/** Runs `run` (and its async continuations) outside any publish request's timing: no spans. */
export function outsidePublicationTiming<T>(run: () => T): T {
  return timing.outside(run);
}

/** Records `run` as one span of the publish request in progress; outside one it only runs `run`. */
export function publicationStage<T>(stage: PublicationTimingStage, run: () => Promise<T>): Promise<T> {
  return timing.stage(stage, run);
}

/** #656 O4: counts one Shopify call of a publication or activation advance in the request's call summary
 * (count, summed and longest duration, failures per kind: a fixed size, so it never crowds out spans). A
 * status write is also its own `status-write` span, at most three per operation (hold, restore and one
 * compensating re-hold), so its step and order show. Nothing about the call but its kind and time is kept. */
export function publicationCall<T>(kind: PublicationCallKind, run: () => Promise<T>): Promise<T> {
  return kind === 'status-write' ? timing.stage('status-write', () => timing.call(kind, run)) : timing.call(kind, run);
}
