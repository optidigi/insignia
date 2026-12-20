import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Pull requests skip release packaging, image builds and the publication stress run unless they touch
// the release path itself. Merge groups, pushes, release/* branches and unreadable refs always run
// them: a merge group's archives are the ones images.yml publishes when main moves to its commit.
const releasePath = [
  /^deployment\//,
  /^scripts\/(?:worker|runtime|release|ci|operations)\//,
  /(?:^|\/)(?:Dockerfile|Containerfile)[^/]*$/,
  /^\.github\/(?:workflows|actions)\//,
  /(?:^|\/)package\.json$/,
  /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|\.node-version)$/,
  /^apps\/web\/test\/admin\/selected-publication-stress-browser\.test\.mts$/,
];

export function touchesReleasePath(files: string[]) {
  return files.some((file) => releasePath.some((pattern) => pattern.test(file)));
}

export function classifyReleaseScope({
  cwd,
  event,
  headRef,
  base,
  head,
}: {
  cwd: string;
  event?: string;
  headRef?: string;
  base?: string;
  head?: string;
}): { release: boolean; reason: string } {
  if (event !== 'pull_request') return { release: true, reason: 'NOT_PULL_REQUEST' };
  if (headRef?.startsWith('release/')) return { release: true, reason: 'RELEASE_BRANCH' };
  if (!base || !head || !/^[a-f0-9]{40}$/i.test(base) || !/^[a-f0-9]{40}$/i.test(head))
    return { release: true, reason: 'REFS_UNAVAILABLE' };
  let files: string[];
  try {
    files = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, head, '--'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split('\0')
      .filter(Boolean);
  } catch {
    return { release: true, reason: 'REFS_UNAVAILABLE' };
  }
  return touchesReleasePath(files)
    ? { release: true, reason: 'RELEASE_PATH_CHANGED' }
    : { release: false, reason: 'NO_RELEASE_PATH_CHANGE' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = classifyReleaseScope({
    cwd: process.cwd(),
    event: process.env.GITHUB_EVENT_NAME,
    headRef: process.env.GITHUB_HEAD_REF,
    base: process.env.CI_BASE_SHA,
    head: process.env.CI_HEAD_SHA,
  });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `release=${result.release}\n`);
  console.log(`Release scope: ${result.release} (${result.reason})`);
}
