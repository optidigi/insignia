import type { CrashGroup, Problem, StoreRef } from '../data/types.ts';
import { groupProblems, type ProblemGroup } from './problems.ts';
import { type Area, problemWords } from './words.ts';

/** A row on Errors: problems of one kind at one store, or a crash in our own code. */
export type Issue = {
  id: string;
  state: 'bad' | 'wait' | 'crash';
  title: string;
  /** Under the title, beside the store. */
  detail: string | null;
  area: Area | 'Crash';
  store: StoreRef | null;
  stores: number;
  times: number;
  days: number[] | null;
  firstAt: string;
  lastAt: string;
  next: string;
};
export const issueStates = { bad: 'Needs you', wait: 'Solves itself', crash: 'For a developer' } as const;
export const issueHref = (id: string) => `/errors/${encodeURIComponent(id)}`;

/** What we can do about it here. Of an erased store nothing is left to change. */
export function problemAction({ kind, needsUs, store }: Problem) {
  return needsUs && store ? problemWords[kind].action : null;
}
const NO_RETRY = 'Send the code to a developer';
/** The next step of a problem that needs us, short and in full. */
export function problemAdvice(problem: Problem): { next: string; todo: string } {
  const { next, todo, action } = problemWords[problem.kind];
  return action === 'retry' && !problemAction(problem) ? { next: NO_RETRY, todo: `${NO_RETRY}.` } : { next, todo };
}

export function problemIssue({ first, all }: ProblemGroup): Issue {
  const words = problemWords[first.kind];
  const everywhere = first.kind === 'shopify-unreachable' && all.length > 1;
  return {
    id: first.id,
    state: first.needsUs ? 'bad' : 'wait',
    title: words.title(first.subject, all.length),
    detail: words.subjectBeside && all.length === 1 ? first.subject : null,
    area: words.area,
    store: everywhere ? null : first.store,
    stores: everywhere ? all.length : first.store ? 1 : 0,
    times: everywhere ? 1 : all.length,
    days: null,
    firstAt: first.since,
    lastAt: all.at(-1)?.since ?? first.since,
    next: first.needsUs ? problemAdvice(first).next : 'Tries again by itself',
  };
}
export const problemIssues = (problems: readonly Problem[]) => groupProblems(problems).map(problemIssue);

const PLACES: Record<string, string> = {
  designer: 'Crash in the Designer',
  admin: 'Crash in the merchant pages',
  server: 'Error on our server',
  worker: 'Error in background work',
};
export function crashIssue(crash: CrashGroup): Issue {
  const [place = '', ...where] = crash.detail.split(', ');
  const known = PLACES[place];
  return {
    id: crash.id,
    state: 'crash',
    title: known ?? crash.title,
    detail: known ? [crash.title, ...where].join(' · ') : crash.detail,
    area: 'Crash',
    store: null,
    stores: crash.stores,
    times: crash.times,
    days: crash.days,
    firstAt: crash.firstSeenAt,
    lastAt: crash.lastSeenAt,
    next: 'Send the link to a developer',
  };
}
