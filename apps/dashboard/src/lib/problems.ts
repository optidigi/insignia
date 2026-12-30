import { PROBLEM_KINDS, type Problem } from '../data/types.ts';
import { DAY } from './format.ts';

/** Nobody solves it by itself, and the store wasn't told yet. */
export const needsUsNow = ({ needsUs, asked }: Pick<Problem, 'needsUs' | 'asked'>) => needsUs && !asked;

/** Problems that ask for the same thing: of one kind at one store, or one kind everywhere when Shopify is away. */
export type ProblemGroup = { first: Problem; all: Problem[] };

export function groupProblems(problems: readonly Problem[]): ProblemGroup[] {
  const groups = new Map<string, ProblemGroup>();
  for (const problem of problems) {
    const place = problem.kind === 'shopify-unreachable' ? 'everywhere' : (problem.store?.id ?? 'none');
    const key = `${problem.kind} ${place} ${problem.needsUs} ${problem.asked !== null} ${problem.dueAt ? problem.code.split(' ')[0] : ''}`;
    const group = groups.get(key);
    if (group) group.all.push(problem);
    else groups.set(key, { first: problem, all: [problem] });
  }
  return [...groups.values()].sort(
    (a, b) =>
      PROBLEM_KINDS.indexOf(a.first.kind) - PROBLEM_KINDS.indexOf(b.first.kind) ||
      a.first.since.localeCompare(b.first.since),
  );
}

/** Less than 7 days before the deadline, or after it. Then not everything is fine, also when it was passed on. */
export const isPressing = ({ dueAt }: Pick<Problem, 'dueAt'>, now: Date) =>
  dueAt !== null && Date.parse(dueAt) - now.getTime() < 7 * DAY;

/** The screen that shows it. */
export const problemPlace = ({ kind }: Problem) => (kind === 'erasure-held' ? '/privacy' : '/errors');
