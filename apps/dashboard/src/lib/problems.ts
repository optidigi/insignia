import { PROBLEM_KINDS, type Problem } from '../data/types.ts';

/** Nobody solves it by itself, and the store wasn't told yet. */
export const needsUsNow = ({ needsUs, asked }: Pick<Problem, 'needsUs' | 'asked'>) => needsUs && !asked;

/** Problems that ask for the same thing: of one kind at one store, or one kind everywhere when Shopify is away. */
export type ProblemGroup = { first: Problem; all: Problem[] };

export function groupProblems(problems: readonly Problem[]): ProblemGroup[] {
  const groups = new Map<string, ProblemGroup>();
  for (const problem of problems) {
    const place = problem.kind === 'shopify-unreachable' ? 'everywhere' : (problem.store?.id ?? 'none');
    const key = `${problem.kind} ${place} ${problem.needsUs} ${problem.asked !== null}`;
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

/** The screen that shows it. */
export const problemPlace = ({ kind }: Problem) => (kind === 'erasure-held' ? '/privacy' : '/errors');
