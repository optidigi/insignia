import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// Which CI run holds the qualified release archives of one main commit. The merge queue fast-forwards
// main to the merge-group commit, so the merge group's CI run has already qualified and packaged the
// exact commit the push to main lands. One rule serves both readers:
//   ci.yml (push to main, --reuse): reuse that merge-group run instead of running every suite again.
//   images.yml (--trigger RUN): publish only archives of a run that qualifies for this exact commit.
// A run qualifies when it is a completed, successful CI run of this repository for exactly that commit,
// from a merge group or a push (never a pull request, so never a fork), whose archive jobs all
// succeeded and whose six archives still exist (CI artifacts expire after three days).

/** CI jobs that keep release archives; ci.yml names them, images.yml downloads what they keep. */
export const archiveJobs = [
  'Runtime / release packages and images',
  'Runtime / web and worker images',
  'Runtime / site image',
] as const;
/** Artifact name prefixes of the six archives, each kept as `<prefix>-<run id>-<attempt>`. */
export const archiveFamilies = [
  'm5-web-image',
  'm5-024-worker-image',
  'release-verifier',
  'operations-runtime',
  'artwork-inspector',
  'site-image',
] as const;
const trustedEvents = new Set(['merge_group', 'push']);
const workflowPath = '.github/workflows/ci.yml';

export type Run = {
  id: number;
  event: string;
  head_sha: string;
  path: string;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  head_repository: { full_name: string } | null;
  run_attempt: number;
};
export type Job = { name: string; conclusion: string | null };
export type Artifact = { name: string; expired: boolean };
export type Github = {
  runs: (sha: string) => Promise<Run[]>;
  run: (id: number) => Promise<Run>;
  jobs: (id: number) => Promise<Job[]>;
  artifacts: (id: number) => Promise<Artifact[]>;
};

/** A trusted run of this repository's CI for exactly this commit, finished or not. */
export function candidate(run: Run, repository: string, sha: string) {
  return (
    trustedEvents.has(run.event) &&
    run.head_sha === sha &&
    run.path === workflowPath &&
    run.head_repository?.full_name === repository
  );
}

/** Every archive job succeeded (in some attempt: "Re-run failed jobs" keeps earlier archives). */
export function keptArchives(jobs: Job[]) {
  return archiveJobs.every((name) => jobs.some((job) => job.name === name && job.conclusion === 'success'));
}

/** Each of the six archives of run `id` still exists (in some attempt). */
export function archivesPresent(artifacts: Artifact[], id: number) {
  return archiveFamilies.every((family) =>
    artifacts.some((artifact) => !artifact.expired && new RegExp(`^${family}-${id}-\\d+$`).test(artifact.name)),
  );
}

/**
 * The marker a `reused` push run attempt keeps: its own run id and attempt, then the merge-group run it
 * reused. Artifacts of earlier attempts survive a re-run, so only the triggering attempt's marker counts.
 */
export const markerPattern = (runId: number, attempt: number) =>
  new RegExp(`^release-source-${runId}-${attempt}-(\\d+)$`);

export async function qualifies(github: Github, run: Run, repository: string, sha: string) {
  return (
    candidate(run, repository, sha) &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    keptArchives(await github.jobs(run.id)) &&
    archivesPresent(await github.artifacts(run.id), run.id)
  );
}

/** ci.yml: the newest qualifying merge-group run of `sha`, or null (then the push runs everything). */
export async function reusableMergeGroup(github: Github, repository: string, sha: string, runs: Run[]) {
  const groups = runs
    .filter((run) => run.event === 'merge_group')
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const run of groups) if (await qualifies(github, run, repository, sha)) return run;
  return null;
}

/**
 * images.yml: the run whose archives to publish for the successful push run `trigger` of `sha` (its
 * latest attempt, which triggered custody). A `reused` attempt names its merge-group run in a marker;
 * that exact run must still qualify. Without a
 * marker the push run ran its own jobs: null when it built no archives (docs route), else it must
 * qualify. Anything else throws, so custody fails instead of reporting success without images.
 */
export async function publicationSource(github: Github, repository: string, sha: string, trigger: number) {
  const run = await github.run(trigger);
  if (!candidate(run, repository, sha) || run.event !== 'push' || run.conclusion !== 'success')
    throw new Error(`Run ${trigger} is not a successful push CI run of ${sha}`);
  const marked = new Set(
    (await github.artifacts(trigger))
      .filter((artifact) => !artifact.expired)
      .flatMap((artifact) => markerPattern(trigger, run.run_attempt).exec(artifact.name)?.[1] ?? []),
  );
  if (marked.size > 1)
    throw new Error(
      `Run ${trigger} attempt ${run.run_attempt} names more than one source run: ${[...marked].join(', ')}`,
    );
  const [source] = marked;
  if (source) {
    const reused = await github.run(Number(source));
    if (!(await qualifies(github, reused, repository, sha)))
      throw new Error(`Run ${trigger} reused run ${source}, which no longer qualifies for ${sha}`);
    return reused;
  }
  const jobs = await github.jobs(trigger);
  if (!archiveJobs.some((name) => jobs.some((job) => job.name === name && job.conclusion === 'success'))) return null;
  if (!(await qualifies(github, run, repository, sha)))
    throw new Error(`Run ${trigger} built release archives for ${sha} but they do not all qualify`);
  return run;
}

async function api<T>(path: string, token: string): Promise<T> {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub API ${path} answered HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function listAll<T>(path: string, key: string, token: string) {
  const items: T[] = [];
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const body = await api<Record<string, T[]>>(`${path}${separator}per_page=100&page=${page}`, token);
    const batch = body[key] ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // --reuse [--wait SECONDS]: the merge-group run to reuse, after waiting while one is still running.
  // --trigger RUN: the run whose archives images.yml publishes for push run RUN.
  const { values } = parseArgs({
    options: {
      sha: { type: 'string' },
      reuse: { type: 'boolean' },
      trigger: { type: 'string' },
      wait: { type: 'string' },
    },
  });
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const token = process.env.GH_TOKEN ?? '';
  const sha = values.sha ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !token || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error('release-source needs GITHUB_REPOSITORY, GH_TOKEN and --sha <40-hex commit>');
  const wait = Number(values.wait ?? 0);
  if (!Number.isFinite(wait) || wait < 0 || wait > 600) throw new Error('--wait must be 0 to 600 seconds');
  const trigger = values.trigger === undefined ? undefined : Number(values.trigger);
  if (Boolean(values.reuse) === (trigger !== undefined) || (trigger !== undefined && !Number.isSafeInteger(trigger)))
    throw new Error('Pass exactly one of --reuse or --trigger <run id>');
  const github: Github = {
    runs: (commit) =>
      listAll<Run>(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${commit}`, 'workflow_runs', token),
    run: (id) => api<Run>(`repos/${repository}/actions/runs/${id}`, token),
    jobs: (id) => listAll<Job>(`repos/${repository}/actions/runs/${id}/jobs?filter=all`, 'jobs', token),
    artifacts: (id) => listAll<Artifact>(`repos/${repository}/actions/runs/${id}/artifacts`, 'artifacts', token),
  };
  let source: Run | null;
  if (trigger !== undefined) source = await publicationSource(github, repository, sha, trigger);
  else {
    const deadline = Date.now() + wait * 1000;
    let runs: Run[];
    for (;;) {
      runs = (await github.runs(sha)).filter((run) => candidate(run, repository, sha) && run.event === 'merge_group');
      const running = runs.filter((run) => run.status !== 'completed');
      if (running.length === 0 || Date.now() >= deadline) break;
      console.error(`Waiting for merge-group run(s) ${running.map((run) => run.id).join(', ')} of ${sha}`);
      await new Promise((done) => setTimeout(done, 10_000));
    }
    source = await reusableMergeGroup(github, repository, sha, runs);
  }
  console.error(
    source
      ? `Release archives of ${sha}: ${source.event} run ${source.id}`
      : `No CI run of ${sha} holds release archives to use`,
  );
  // The run id (or nothing) is the only standard output.
  if (source) console.log(source.id);
}
