import { randomUUID } from 'node:crypto';
import {
  PUBLICATION_CALL_KINDS,
  type PublicationCallKind,
  type PublicationTimingDiagnostic,
  type PublicationTimingStage,
} from '@insignia/observability';
import { createRequestTiming } from './request-timing.ts';

const timing = createRequestTiming<PublicationTimingStage, PublicationCallKind>(PUBLICATION_CALL_KINDS);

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

export function outsidePublicationTiming<T>(run: () => T): T {
  return timing.outside(run);
}

export function publicationStage<T>(stage: PublicationTimingStage, run: () => Promise<T>): Promise<T> {
  return timing.stage(stage, run);
}

/** A fixed-size tally, so it never crowds out spans. */
export function publicationCall<T>(kind: PublicationCallKind, run: () => Promise<T>): Promise<T> {
  return timing.call(kind, run);
}
