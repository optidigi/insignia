import type { ConfigTimingDiagnostic, ConfigTimingStage } from '@insignia/observability';
import { createRequestTiming } from './request-timing.ts';

const timing = createRequestTiming<ConfigTimingStage>();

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

export function configStage<T>(stage: ConfigTimingStage, run: () => Promise<T>): Promise<T> {
  return timing.stage(stage, run);
}
