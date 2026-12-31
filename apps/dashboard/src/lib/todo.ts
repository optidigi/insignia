import type { Crashes, Problem, SystemOverview } from '../data/types.ts';
import { errorIssues, type Issue, isError, isGrowing, problemIssues } from './issues.ts';
import { isPressing } from './problems.ts';
import { checkReport, systemProblems, unreadChecks } from './system.ts';

/** One order or email, or work of ours that nobody waits for. */
const SMALL = new Set(['order-unread', 'email-uncertain', 'message-failed', 'file-cleanup']);
/** How long an error that isn't seen again still counts as one of today. */
const RECENT = 2 * 24 * 60 * 60_000;

/** The worst is 0: it grows, or Shopify's deadline is close. Then what stops a store, a later deadline, and the rest. */
function weight(issue: Issue, now: Date): 0 | 1 | 2 | 3 {
  const [first] = issue.problems;
  if (first?.dueAt) return isPressing(first, now) ? 0 : 2;
  if (isError(issue)) {
    if (isGrowing(issue.error)) return 0;
    return now.getTime() - Date.parse(issue.lastAt) < RECENT ? 1 : 3;
  }
  return first && SMALL.has(first.kind) ? 3 : 1;
}
export const issueLook = (issue: Issue, now: Date) =>
  issue.job ? (['bad', 'bad', 'wait', ''] as const)[weight(issue, now)] : '';
const dueAt = ({ problems: [first] }: Issue) => first?.dueAt ?? '';

/** Everything that is open. `system` is null where another view already shows it. */
export function readTodo(
  found: { problems: readonly Problem[]; crashes: Crashes; system: SystemOverview | null },
  now: Date,
) {
  const { crashes, system } = found;
  const issues = [...problemIssues(found.problems), ...errorIssues(crashes, now).sort((a, b) => b.stores - a.stores)];
  const broken = system
    ? systemProblems(system, now).map((check) => ({ ...check, report: checkReport(check, system, now) }))
    : [];
  const needs = issues
    .filter(({ job }) => job)
    .sort((a, b) => weight(a, now) - weight(b, now) || dueAt(a).localeCompare(dueAt(b)));
  const inState = (state: Issue['state']) => issues.filter((issue) => issue.state === state);
  const wait = inState('wait');
  const count = broken.length + needs.length;
  return {
    /** What can't be known now: why PostHog's errors are missing, and the parts that the monitor doesn't tell about. */
    unread: {
      errors: crashes.state === 'read' ? null : crashes.state,
      checks: system ? unreadChecks(system, now) : [],
    },
    broken,
    needs,
    wait,
    asked: inState('asked'),
    passed: inState('passed'),
    /** What needs someone. */
    count,
    /** The number at Errors: that, and what solves itself. */
    open: count + wait.length,
  };
}
export type Todo = ReturnType<typeof readTodo>;

/** The menu, Home and Errors all read it here, so that their numbers are the same. */
export async function todoOf({ data, view }: Pick<App.Locals, 'data' | 'view'>, crashes: Promise<Crashes>) {
  const [problems, found, system] = await Promise.all([
    data.problems(),
    crashes,
    // What is about both views is said once.
    view === 'live' ? data.system() : null,
  ]);
  return readTodo({ problems, crashes: found, system }, data.now());
}
