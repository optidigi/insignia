import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Markdown that no build, package, image or test reads: repository-root, docs/ and agent skill notes.
// Source-tree Markdown (apps, packages, frontend, extensions, scripts, deployment) stays full-route.
const prose = /^(?:[^/]+|docs\/.+|\.agents\/.+)\.md$/;
const full = (reason: string) => ({ route: 'full', reason });
function refuse(code: string): never {
  throw new Error(code);
}
const likelySecret =
  /shpat_|shpss_|cfat_|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|BEGIN (?:RSA |EC )?PRIVATE KEY|\bBearer\s+[\w.~+/=-]{20,}|[?&](?:token|secret|signature|X-Amz-Signature)=/i;

/**
 * Classifies a change from the actual commit trees; no caller-supplied file list can select the docs
 * route. Markdown-only changes outside source trees take the docs route, whose CI step checks current
 * document links and command targets (`pnpm check:source`). Anything else is full.
 */
export function classifyStatusDocs({
  cwd,
  base,
  head,
}: {
  cwd: string;
  base?: unknown;
  head?: unknown;
  files?: unknown;
}) {
  if (
    typeof base !== 'string' ||
    typeof head !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(base) ||
    !/^[a-f0-9]{40}$/i.test(head)
  )
    return full('REFS_UNAVAILABLE');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'] });
  const changes: { status: string; file: string }[] = [];
  try {
    for (const ref of [base, head])
      if (git('rev-parse', '--verify', `${ref}^{commit}`).trim().toLowerCase() !== ref.toLowerCase())
        return full('REFS_UNAVAILABLE');
    const fields = git(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-status',
      '-z',
      base,
      head,
      '--',
    ).split('\0');
    if (fields.pop() !== '' || fields.length % 2) return full('UNRECOGNIZED_CHANGE');
    for (let i = 0; i < fields.length; i += 2) {
      const status = fields[i],
        file = fields[i + 1];
      if (!status || !file) return full('UNRECOGNIZED_CHANGE');
      changes.push({ status, file });
    }
  } catch {
    return full('REFS_UNAVAILABLE');
  }
  if (
    !changes.length ||
    changes.some(({ status, file }) => !/^[ADM]$/.test(status) || !prose.test(file) || /\p{Cc}/u.test(file))
  )
    return full('UNRECOGNIZED_CHANGE');
  for (const { status, file } of changes) {
    if (status === 'D') continue;
    let after: string;
    try {
      if (!git('ls-tree', head, '--', file).startsWith('100644 blob ')) return full('UNRECOGNIZED_CHANGE');
      after = git('show', `${head}:${file}`);
    } catch {
      return full('REFS_UNAVAILABLE');
    }
    if (Buffer.byteLength(after) > 1048576) return full('UNRECOGNIZED_CHANGE');
    if (likelySecret.test(after)) refuse(`STATUS_SECRET_REFUSED ${JSON.stringify(file)}`);
  }
  return { route: 'docs', reason: 'PROSE_ONLY' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = classifyStatusDocs({
      cwd: process.cwd(),
      base: process.env.CI_BASE_SHA,
      head: process.env.CI_HEAD_SHA,
    });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `route=${result.route}\n`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        result.route === 'docs'
          ? '### Documentation-only change\n\nOnly Markdown outside source trees changed. Likely credentials, current-document links and command targets are checked; behavior, PostgreSQL, browser, process and Wasm suites were **not selected**.\n'
          : '### Full verification selected\n\nThe change is outside the documentation route, or exact refs were unavailable. Existing full checks and failure semantics apply; classification does not report their outcome.\n',
      );
    console.log(`CI route: ${result.route} (${result.reason})`);
  } catch (error) {
    // The code names the rule and file only; a refused value is never printed.
    console.error(`Documentation route refused: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
    process.exitCode = 1;
  }
}
