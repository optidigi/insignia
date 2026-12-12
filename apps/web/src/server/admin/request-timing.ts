import { AsyncLocalStorage } from 'node:async_hooks';

export type TimingSpan<Stage extends string> = {
  id: number;
  parentId: number | null;
  stage: Stage;
  offsetMs: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'unfinished';
};
export type TimingSummary<Stage extends string> = { totalMs: number; truncated: boolean; spans: TimingSpan<Stage>[] };
type Timing<Stage extends string> = {
  start: number;
  now: () => number;
  spans: TimingSpan<Stage>[];
  truncated: boolean;
};

const milliseconds = (value: number) => Math.min(86400000, Math.max(0, Math.floor(value)));

/** One kind of request timing (publish, configuration read or save) with its own finite stages.
 * `time` times one request: `stage` calls made while its `run` is pending (in any of its async
 * continuations) become its spans, and `report` receives the summary once `run` settles. Timing never
 * changes the request: its result or error is returned unchanged, and a throwing `report` is ignored. */
export function createRequestTiming<Stage extends string>() {
  const context = new AsyncLocalStorage<{ timing: Timing<Stage>; parentId: number | null }>();
  return {
    async time<T>(
      run: () => Promise<T>,
      report: ((settled: { value: T } | { error: unknown }, summary: TimingSummary<Stage>) => void) | undefined,
      now: () => number = () => performance.now(),
    ): Promise<T> {
      if (!report) return run();
      const timing: Timing<Stage> = { start: now(), now, spans: [], truncated: false };
      let settled: { value: T } | { error: unknown };
      try {
        settled = { value: await context.run({ timing, parentId: null }, run) };
      } catch (error) {
        settled = { error };
      }
      try {
        const totalMs = milliseconds(now() - timing.start);
        report(settled, {
          totalMs,
          truncated: timing.truncated,
          // A failed request can finish while a started sibling still runs; report its elapsed time.
          spans: timing.spans.map((span) =>
            span.outcome === 'unfinished' ? { ...span, durationMs: Math.max(0, totalMs - span.offsetMs) } : { ...span },
          ),
        });
      } catch {
        /* Timing never changes the request outcome. */
      }
      if ('error' in settled) throw settled.error;
      return settled.value;
    },
    /** Runs `run` (and its async continuations) outside any timed request: no spans. */
    outside<T>(run: () => T): T {
      return context.exit(run);
    },
    /** Records `run` as one span of the timed request in progress; outside one it only runs `run`. */
    async stage<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
      const parent = context.getStore();
      if (!parent) return run();
      const { timing } = parent;
      const start = timing.now();
      const span: TimingSpan<Stage> | undefined =
        timing.spans.length < 64
          ? {
              id: timing.spans.length + 1,
              parentId: parent.parentId,
              stage,
              offsetMs: milliseconds(start - timing.start),
              durationMs: 0,
              outcome: 'unfinished',
            }
          : undefined;
      if (span) timing.spans.push(span);
      else timing.truncated = true;
      return context.run({ timing, parentId: span?.id ?? parent.parentId }, async () => {
        try {
          const result = await run();
          if (span) span.outcome = 'success';
          return result;
        } catch (error) {
          if (span) span.outcome = 'failure';
          throw error;
        } finally {
          if (span) span.durationMs = milliseconds(timing.now() - start);
        }
      });
    },
  };
}
