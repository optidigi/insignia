import type { Crashes, Problem, SystemOverview } from '../data/types.ts';
import { errorIssues, type Issue, type Job, problemIssues } from './issues.ts';
import { daysLeft, problemPlace } from './problems.ts';
import { systemProblems, unreadChecks } from './system.ts';

/** A deadline with fewer days left than this stands above everything else. */
const SOON = 20;

/** Everything that is open, by what we do about it. `system` is null where another view already shows it. */
export function readTodo(
  found: { problems: readonly Problem[]; crashes: Crashes; system: SystemOverview | null },
  now: Date,
) {
  const listed = found.problems.filter((problem) => problemPlace(problem) === '/errors');
  const erasures = problemIssues(found.problems.filter((problem) => problemPlace(problem) === '/privacy'));
  const errors = [...problemIssues(listed), ...errorIssues(found.crashes, now)];
  const broken = found.system ? systemProblems(found.system, now) : [];
  const soon = [...erasures, ...errors].filter(
    ({ problems: [first], firstAt }) => first?.dueAt && daysLeft(firstAt, now) < SOON,
  );
  const urgent = soon.filter(({ job }) => job);
  const needs = errors.filter(({ job }) => job);
  const rest = [...needs, ...erasures].filter((issue) => issue.job && !urgent.includes(issue));
  const of = (job: Job) => rest.filter((issue) => issue.job === job);
  const inState = (state: Issue['state']) => errors.filter((issue) => issue.state === state);
  const [wait, bug] = [inState('wait'), inState('bug')];
  return {
    /** Parts of the system that the monitor doesn't tell about. */
    unread: found.system ? unreadChecks(found.system) : [],
    broken,
    urgent,
    /** Not in the count, but the days go on. */
    passedSoon: soon.filter(({ state }) => state === 'passed'),
    jobs: { write: of('write'), retry: of('retry'), report: of('report') },
    other: of('other'),
    count: broken.length + urgent.length + rest.length,
    /** What All errors lists. Privacy requests have their own page, but what was passed on stands together. */
    errors: {
      all: [...needs, ...wait, ...bug],
      needs,
      asked: inState('asked'),
      passed: [...erasures, ...errors].filter(({ state }) => state === 'passed'),
      wait,
      bug,
    },
  };
}
