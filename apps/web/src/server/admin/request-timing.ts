import { AsyncLocalStorage } from 'node:async_hooks';

export type TimingSpan<Stage extends string> = {
  id: number;
  parentId: number | null;
  stage: Stage;
  offsetMs: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'unfinished';
};
/** Every call of one kind in a timed request (#656 O4): a fixed-size tally, however many calls there were. */
export type TimingCalls<Kind extends string> = {
  kind: Kind;
  count: number;
  totalMs: number;
  maxMs: number;
  failures: number;
};
export type TimingSummary<Stage extends string, Kind extends string = never> = {
  totalMs: number;
  truncated: boolean;
  spans: TimingSpan<Stage>[];
  /** Present only when a call was counted, one entry per kind in `kinds` order. */
  calls?: TimingCalls<Kind>[];
};
type Timing<Stage extends string, Kind extends string> = {
  start: number;
  now: () => number;
  spans: TimingSpan<Stage>[];
  truncated: boolean;
  calls: Map<Kind, TimingCalls<Kind>>;
};

const milliseconds = (value: number) => Math.min(86400000, Math.max(0, Math.floor(value)));

/** One kind of request timing (publish, configuration read or save) with its own finite stages.
 * `time` times one request: `stage` calls made while its `run` is pending (in any of its async
 * continuations) become its spans, and `report` receives the summary once `run` settles. Timing never
 * changes the request: its result or error is returned unchanged, and a throwing `report` is ignored. */
export function createRequestTiming<Stage extends string, Kind extends string = never>(kinds: readonly Kind[] = []) {
  const context = new AsyncLocalStorage<{ timing: Timing<Stage, Kind>; parentId: number | null }>();
  return {
    async time<T>(
      run: () => Promise<T>,
      report: ((settled: { value: T } | { error: unknown }, summary: TimingSummary<Stage, Kind>) => void) | undefined,
      now: () => number = () => performance.now(),
    ): Promise<T> {
      if (!report) return run();
      const timing: Timing<Stage, Kind> = { start: now(), now, spans: [], truncated: false, calls: new Map() };
      let settled: { value: T } | { error: unknown };
      try {
        settled = { value: await context.run({ timing, parentId: null }, run) };
      } catch (error) {
        settled = { error };
      }
      try {
        const totalMs = milliseconds(now() - timing.start);
        const calls = kinds.flatMap((kind) => {
          const entry = timing.calls.get(kind);
          return entry ? [{ ...entry }] : [];
        });
        report(settled, {
          totalMs,
          truncated: timing.truncated,
          // A failed request can finish while a started sibling still runs; report its elapsed time.
          spans: timing.spans.map((span) =>
            span.outcome === 'unfinished' ? { ...span, durationMs: Math.max(0, totalMs - span.offsetMs) } : { ...span },
          ),
          ...(calls.length ? { calls } : {}),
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
    /** Counts `run` as one call of `kind` in the timed request in progress: its duration and whether it threw.
     * Calls finishing after the request was reported are not counted. Outside a timed request it only runs `run`. */
    async call<T>(kind: Kind, run: () => Promise<T>): Promise<T> {
      const timing = context.getStore()?.timing;
      if (!timing) return run();
      const start = timing.now();
      let failed = false;
      try {
        return await run();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const ms = milliseconds(timing.now() - start);
        const entry = timing.calls.get(kind) ?? { kind, count: 0, totalMs: 0, maxMs: 0, failures: 0 };
        timing.calls.set(kind, {
          kind,
          count: Math.min(10000, entry.count + 1),
          totalMs: Math.min(86400000, entry.totalMs + ms),
          maxMs: Math.max(entry.maxMs, ms),
          failures: Math.min(10000, entry.failures + (failed ? 1 : 0)),
        });
      }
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
