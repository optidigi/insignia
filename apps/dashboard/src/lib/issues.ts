import { COPY_REPORT, COPY_REPORT_SHORT, type ErrorWords, explainError } from '@insignia/observability/error-words';
import type { Crashes, CrashGroup, Problem, StoreRef } from '../data/types.ts';
import { count, DAY } from './format.ts';
import { storeMessage, toldTo } from './messages.ts';
import { daysLeft, groupProblems, needsUsNow, type ProblemGroup, workDue } from './problems.ts';
import { asksReport, report } from './report.ts';
import { type Area, isStoreStop, problemWait, problemWords } from './words.ts';

/** What we do about it: write to the store, try it again, or pass it on. `other`: something else, which it says. */
export type Job = 'write' | 'retry' | 'report' | 'other';
/** Problems of one kind at one store, or an error that PostHog has. */
export type Issue = {
  id: string;
  /** `asked`: the store was told, and has to do something. `passed`: the report was passed on. */
  state: 'bad' | 'asked' | 'passed' | 'wait' | 'bug';
  /** Who did that, and when. */
  told: Problem['asked'];
  /** Null when it doesn't need us now. */
  job: Job | null;
  title: string;
  /** Beside the title. */
  detail: string | null;
  area: Area | 'Insignia';
  store: StoreRef | null;
  stores: number;
  /** What the database has of it. Empty for an error from PostHog. */
  problems: readonly Problem[];
  /** Ready to send to the store. */
  message: string | null;
  firstAt: string;
  lastAt: string;
  what: string;
  next: string;
  todo: string;
};
export type ErrorIssue = Issue & { words: ErrorWords; error: CrashGroup };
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

function jobOf(problem: Problem, message: string | null): Job | null {
  if (!needsUsNow(problem)) return null;
  if (problemWords[problem.kind].action === 'retry') return problem.store ? 'retry' : 'report';
  if (toldTo(problem.kind) === 'report') return 'report';
  return message && problem.store ? 'write' : 'other';
}

export function problemIssue({ first, all }: ProblemGroup): Issue {
  const words = problemWords[first.kind];
  const everywhere = first.kind === 'shopify-unreachable' && all.length > 1;
  const subjects = all.map(({ subject }) => subject);
  const message = storeMessage(first.kind, subjects);
  const job = jobOf(first, message);
  const passOn = words.action === 'retry' && !first.store;
  const told = toldTo(first.kind) === 'report' ? 'passed' : 'asked';
  return {
    id: first.id,
    state: first.asked ? told : first.needsUs ? 'bad' : 'wait',
    told: first.asked,
    job,
    title: words.title(first.subject, all.length),
    detail: words.subjectBeside && all.length === 1 ? first.subject : null,
    area: words.area,
    store: everywhere ? null : first.store,
    stores: everywhere ? all.length : first.store ? 1 : 0,
    problems: all,
    message,
    firstAt: first.since,
    lastAt: all.at(-1)?.since ?? first.since,
    what: words.what,
    next: first.asked
      ? issueStates[told]
      : !first.needsUs && !isStoreStop(first)
        ? 'Tries again by itself'
        : passOn
          ? COPY_REPORT_SHORT
          : words.next,
    todo: !first.needsUs ? problemWait(first) : passOn ? COPY_REPORT : words.todo,
  };
}
export const problemIssues = (problems: readonly Problem[]) => groupProblems(problems).map(problemIssue);

/** An error from PostHog in plain words. Null when the database already shows it, or for an outage that is over. */
export function errorIssue(error: CrashGroup, now: Date): ErrorIssue | null {
  const words = explainError(error.title, error.detail);
  if (words.inDatabase || (words.state === 'wait' && now.getTime() - Date.parse(error.lastSeenAt) > DAY)) return null;
  const told = words.state === 'wait' ? null : error.asked;
  return {
    id: error.id,
    state: told ? 'passed' : words.state,
    told,
    job: words.state !== 'wait' && !told ? 'report' : null,
    title: words.title,
    detail: words.during,
    area: words.title.startsWith('Shopify') ? 'Shopify' : 'Insignia',
    store: null,
    stores: error.stores,
    problems: [],
    message: null,
    firstAt: error.firstSeenAt,
    lastAt: error.lastSeenAt,
    what: `${words.what}${words.during ? ` ${words.during}.` : ''}`,
    next: told ? issueStates.passed : words.next,
    todo: words.todo,
    words,
    error,
  };
}
export const errorIssues = (crashes: Crashes, now: Date) =>
  crashes.state === 'read' ? crashes.groups.flatMap((error) => errorIssue(error, now) ?? []) : [];

export const isError = (issue: Issue): issue is ErrorIssue => 'error' in issue;
/** A deadline says how many days are left. */
export function issueTitle({ title, firstAt, problems: [first] }: Issue, now: Date): string {
  if (!first?.dueAt) return title;
  const left = daysLeft(firstAt, now);
  return left ? `${count(left, 'day')} left to ${workDue(first)}` : `Shopify’s 30 days to ${workDue(first)} are over`;
}
/** The time in a list: how long a problem has been there, or when an error was seen last. */
export const listedAt = (issue: Issue) => (isError(issue) ? issue.lastAt : issue.firstAt);
export const issueCodes = (issue: Issue) => [
  ...new Set(
    isError(issue)
      ? [issue.error.title, issue.words.event, ...issue.words.codes]
      : issue.problems.map(({ code }) => code),
  ),
];
const lastTwoDays = ({ days }: CrashGroup, until = days.length) =>
  days.slice(Math.max(0, until - 2), until).reduce((sum, day) => sum + day, 0);
/** More often in the last 2 days than in the 2 before, and not less on the last. Once or twice says nothing yet. */
export const isGrowing = (error: CrashGroup) =>
  lastTwoDays(error) > Math.max(2, lastTwoDays(error, error.days.length - 2)) &&
  (error.days.at(-1) ?? 0) >= (error.days.at(-2) ?? 0);
export const howOftenShort = (error: CrashGroup) =>
  isGrowing(error)
    ? `at least ${count(lastTwoDays(error), 'time')} in 2 days, and growing`
    : `at least ${count(error.times, 'time')} in 30 days`;
export const howOften = ({ times, stores }: CrashGroup) =>
  `At least ${count(times, 'time')} in 30 days, at up to ${count(Math.max(1, stores), 'store')}`;

/** What "Passed on" is about. Empty where that can't be noted, as for work of an erased store that has to be tried again. */
export const reported = (issue: Issue): readonly { id: string }[] =>
  isError(issue) ? [issue] : issue.problems.filter(({ kind }) => toldTo(kind) === 'report');

/** What to give to whoever fixes Insignia. Null when nobody has to. */
export function issueReport(issue: Issue): string | null {
  const known = isError(issue) ? issue : null;
  if (!known && !asksReport(issue.todo)) return null;
  const [first] = issue.problems;
  return report(issue.title, {
    'What happened': issue.what,
    Codes: issueCodes(issue).join(' '),
    'Part of Insignia': known?.words.surface,
    'Place in the code': known?.words.place,
    'Store ID': issue.store?.id,
    Order: first?.kind === 'order-unread' ? issue.problems.map(({ subject }) => subject).join(', ') : null,
    'How often': known ? howOften(known.error) : count(issue.problems.length, 'time'),
    'First seen': issue.firstAt,
    'Last seen': issue.lastAt,
    PostHog: known?.error.url,
  });
}
