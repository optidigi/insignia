import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

// Runtime and packaging code asserts the exact Node version it runs on. A Node update that misses
// one of these pins passes CI and then fails only where that code runs: on 1 Dec 2026 the
// verifier's collection launch still asserted v24.22.3 after the Node 26 update and every buyer
// release-evidence request was refused in production.

/** The only source files allowed to spell the exact runtime. Each declares one named constant that
 * everything else imports, because it is a self-contained packaged boundary (or the host-side one). */
const RUNTIME_CONSTANTS = new Map([
  ['scripts/runtime/node-runtime.mts', 'PINNED_NODE_VERSION'],
  ['deployment/release-verifier/artifact.mts', 'VERIFIER_NODE_VERSION'],
  ['deployment/artwork-inspector/start.mts', 'INSPECTOR_NODE_VERSION'],
]);

function grep(pattern: string, ...paths: string[]) {
  try {
    return execFileSync('git', ['grep', '-nIE', pattern, '--', ...paths], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [file, number, ...rest] = line.split(':');
        return { file: String(file), at: `${file}:${number}`, text: rest.join(':') };
      });
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return [];
    throw error;
  }
}

const pinned = async () => {
  const version = `v${(await readFile(`${root}/.node-version`, 'utf8')).trim()}`;
  assert.match(version, /^v\d+\.\d+\.\d+$/);
  return version;
};

test('exact Node runtime literals in code exist only as the declared constants and equal .node-version', async () => {
  const version = await pinned();
  const found = grep(
    String.raw`(^|[^0-9A-Za-z./_-])v[0-9]+\.[0-9]+\.[0-9]+([^0-9A-Za-z./_-]|$)`,
    '*.mts',
    '*.ts',
    '*.mjs',
    '*.js',
    '*.sh',
    ':!*.test.mts',
    ':!*.test.ts',
    ':!**/dist/**',
  );
  const declared = new Set<string>();
  const stray = found.filter(({ file, text }) => {
    const name = RUNTIME_CONSTANTS.get(file);
    if (name && new RegExp(String.raw`^(export )?const ${name} = '${version.replaceAll('.', '\\.')}';$`).test(text)) {
      declared.add(file);
      return false;
    }
    return true;
  });
  assert.deepEqual(
    stray.map(({ at, text }) => `${at} ${text.trim()}`),
    [],
    'import a declared runtime constant (or read .node-version) instead of a literal',
  );
  assert.deepEqual([...declared].sort(), [...RUNTIME_CONSTANTS.keys()].sort(), 'runtime_constant_missing_or_stale');
});

test('every image base and engine pin equals .node-version', async () => {
  const version = (await pinned()).slice(1);
  const images = grep(String.raw`^FROM[[:space:]]+([^[:space:]]+/)?node[:@]`, '*Dockerfile*', '*Containerfile*');
  assert.ok(images.length >= 4, 'node_image_pins_not_found');
  const nodeImagePin =
    /^FROM public\.ecr\.aws\/docker\/library\/node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:[0-9a-f]{64}$/;
  const pins = [
    ...images.map((hit) => ({
      ...hit,
      value: nodeImagePin.exec(hit.text)?.[1],
    })),
    ...grep(String.raw`^ *"node": "[^/]`, '*package.json').map((hit) => ({
      ...hit,
      value: /^"node": "(\d+\.\d+\.\d+)",?$/.exec(hit.text.trim())?.[1],
    })),
  ];
  assert.ok(pins.length >= 6, 'runtime_pins_not_found');
  assert.deepEqual(
    pins.filter(({ value }) => value !== version).map(({ at, text }) => `${at} ${text.trim()}`),
    [],
  );
});

const ciFiles = ['.github/workflows/*.yml', '.github/actions/*.yml'];

test('every CI Node setup reads .node-version instead of spelling a version', async () => {
  const literals = grep('node-version:', ...ciFiles);
  assert.deepEqual(
    literals.map(({ at, text }) => `${at} ${text.trim()}`),
    [],
    'use node-version-file: .node-version so CI cannot drift from the pin',
  );
  const setups = grep('uses: actions/setup-node@', ...ciFiles);
  // The build job, the shared restore-workspace action and image custody.
  assert.deepEqual(
    setups.map(({ file }) => file),
    ['.github/actions/restore-workspace/action.yml', '.github/workflows/ci.yml', '.github/workflows/images.yml'],
  );
  const unpinned: string[] = [];
  for (const { file, at } of setups) {
    const lines = (await readFile(`${root}/${file}`, 'utf8')).split('\n');
    const start = Number(at.slice(file.length + 1));
    const indent = /^\s*/.exec(lines[start - 1] ?? '')?.[0].length ?? 0;
    const step: string[] = [];
    for (let index = start; index < lines.length; index++) {
      const line = lines[index] ?? '';
      const lineIndent = /^\s*/.exec(line)?.[0].length ?? 0;
      if (line.trim() && (lineIndent <= indent || line.trim().startsWith('- '))) break;
      step.push(line.trim());
    }
    if (!step.includes('node-version-file: .node-version')) unpinned.push(at);
  }
  assert.deepEqual(unpinned, [], 'setup-node step without node-version-file: .node-version');
});
