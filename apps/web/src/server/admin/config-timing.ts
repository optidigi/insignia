import type { ConfigTimingDiagnostic, ConfigTimingStage } from '@insignia/observability';
import { createRequestTiming } from './request-timing.ts';

const timing = createRequestTiming<ConfigTimingStage>();

/** Times one product configuration read, draft save or draft create (#713), like a publish request's
 * timing: `configStage` calls made while `run` is pending become its spans. `summarize` names the
 * request's operation and outcome, or null when the request was another command (nothing is reported).
 * Timing never changes the request; a throwing `report` is ignored. */
export function timeConfigRequest<T>(
  correlationId: string,
  run: () => Promise<T>,
  summarize: (
    result: { value: T } | { error: unknown },
  ) => Pick<ConfigTimingDiagnostic, 'operation' | 'outcome'> | null,
  report: ((timing: ConfigTimingDiagnostic) => void) | undefined,
  now?: () => number,
): Promise<T> {
  return timing.time(
    run,
    report &&
      ((settled, summary) => {
        const named = summarize(settled);
        if (named) report({ correlationId, ...named, ...summary });
      }),
    now,
  );
}

/** Records `run` as one span of the configuration request in progress; outside one it only runs `run`. */
export function configStage<T>(stage: ConfigTimingStage, run: () => Promise<T>): Promise<T> {
  return timing.stage(stage, run);
}
