import { AsyncLocalStorage } from 'node:async_hooks';

type TimingSpan<Stage extends string> = {
  id: number;
  parentId: number | null;
  stage: Stage;
  offsetMs: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'unfinished';
};
type TimingCalls<Kind extends string> = {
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
          // A failed request can finish while a started sibling still runs; report its elapsed
          // time.
          spans: timing.spans.map((span) =>
            span.outcome === 'unfinished' ? { ...span, durationMs: Math.max(0, totalMs - span.offsetMs) } : { ...span },
          ),
          ...(calls.length ? { calls } : {}),
        });
      } catch {}
      if ('error' in settled) throw settled.error;
      return settled.value;
    },
    outside<T>(run: () => T): T {
      return context.exit(run);
    },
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
