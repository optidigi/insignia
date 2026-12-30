import type { Crashes, Problem, SystemOverview } from '../data/types.ts';
import { errorIssues, type Issue, type Job, problemIssues } from './issues.ts';
import { daysLeft, problemPlace } from './problems.ts';
import { systemProblems } from './system.ts';

/** An erasure with fewer days left than this stands above everything else. */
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
  const urgent = erasures.filter((issue) => issue.job && daysLeft(issue.firstAt, now) < SOON);
  const needs = errors.filter(({ job }) => job);
  const rest = [...needs, ...erasures.filter((issue) => issue.job && !urgent.includes(issue))];
  const of = (job: Job) => rest.filter((issue) => issue.job === job);
  const inState = (state: Issue['state']) => errors.filter((issue) => issue.state === state);
  return {
    broken,
    urgent,
    jobs: { write: of('write'), retry: of('retry'), report: of('report') },
    other: of('other'),
    count: broken.length + urgent.length + rest.length,
    /** What All errors lists: privacy requests have their own page. */
    errors: { needs, asked: inState('asked'), wait: inState('wait'), bug: inState('bug') },
  };
}
