import { COPY_REPORT, COPY_REPORT_SHORT, type ErrorWords, explainError } from '@insignia/observability/error-words';
import type { Crashes, CrashGroup, Problem, StoreRef } from '../data/types.ts';
import { DAY } from './format.ts';
import { toldTo } from './messages.ts';
import { groupProblems, type ProblemGroup } from './problems.ts';
import { type Area, isStoreStop, problemWords } from './words.ts';

/** A row on Errors: problems of one kind at one store, or an error that PostHog has. */
export type Issue = {
  id: string;
  /** `asked`: the store was told, and has to do something. `passed`: the report was passed on. */
  state: 'bad' | 'asked' | 'passed' | 'wait' | 'bug';
  title: string;
  /** Under the title, beside the store. */
  detail: string | null;
  area: Area | 'Insignia';
  store: StoreRef | null;
  stores: number;
  times: number;
  days: number[] | null;
  firstAt: string;
  lastAt: string;
  next: string;
};
export const issueStates = {
  bad: 'Needs you',
  asked: 'Waiting for the store',
  passed: 'Passed on',
  wait: 'Solves itself',
  bug: 'Bug in Insignia',
} as const;
export const issueHref = (id: string) => `/errors/${encodeURIComponent(id)}`;
/** The ID in that address. Astro leaves its colons and slashes encoded. */
export function issueId(param: string | undefined): string {
  try {
    return decodeURIComponent(param ?? '');
  } catch {
    return '';
  }
}

/** What we can do about it here. Of an erased store nothing is left to change. */
export function problemAction({ kind, needsUs, store }: Problem) {
  return needsUs && store ? problemWords[kind].action : null;
}
/** The next step of a problem that needs us, short and in full. */
export function problemAdvice(problem: Problem): { next: string; todo: string } {
  const { next, todo, action } = problemWords[problem.kind];
  return action === 'retry' && !problemAction(problem)
    ? { next: COPY_REPORT_SHORT, todo: COPY_REPORT }
    : { next, todo };
}

export function problemIssue({ first, all }: ProblemGroup): Issue {
  const words = problemWords[first.kind];
  const report = toldTo(first.kind) === 'report';
  const told = report ? 'passed' : 'asked';
  const everywhere = first.kind === 'shopify-unreachable' && all.length > 1;
  return {
    id: first.id,
    state: first.asked ? told : !first.needsUs ? 'wait' : report ? 'bug' : 'bad',
    title: words.title(first.subject, all.length),
    detail: words.subjectBeside && all.length === 1 ? first.subject : null,
    area: words.area,
    store: everywhere ? null : first.store,
    stores: everywhere ? all.length : first.store ? 1 : 0,
    times: everywhere ? 1 : all.length,
    days: null,
    firstAt: first.since,
    lastAt: all.at(-1)?.since ?? first.since,
    next: first.asked
      ? issueStates[told]
      : first.needsUs || isStoreStop(first)
        ? problemAdvice(first).next
        : 'Tries again by itself',
  };
}
export const problemIssues = (problems: readonly Problem[]) => groupProblems(problems).map(problemIssue);

/** An error from PostHog in plain words. Null when the database already shows it, or for an outage that is over. */
export function errorIssue(error: CrashGroup, now: Date): (Issue & { words: ErrorWords }) | null {
  const words = explainError(error.title, error.detail);
  if (words.inDatabase || (words.state === 'wait' && now.getTime() - Date.parse(error.lastSeenAt) > DAY)) return null;
  return {
    id: error.id,
    state: error.asked && words.state !== 'wait' ? 'passed' : words.state,
    title: words.title,
    detail: words.during,
    area: words.title.startsWith('Shopify') ? 'Shopify' : 'Insignia',
    store: null,
    stores: error.stores,
    times: error.times,
    days: error.days,
    firstAt: error.firstSeenAt,
    lastAt: error.lastSeenAt,
    next: error.asked && words.state !== 'wait' ? issueStates.passed : words.next,
    words,
  };
}
export const errorIssues = (crashes: Crashes, now: Date) =>
  crashes.state === 'read' ? crashes.groups.flatMap((error) => errorIssue(error, now) ?? []) : [];
