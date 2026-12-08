import assert from 'node:assert/strict';
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { test } from 'node:test';
import { classifyStatusDocs } from './status-docs.mts';

const state = 'docs/delivery/state.md';
const root = resolve(import.meta.dirname, '../..');
type Fixture = {
  cwd: string;
  git: (...args: string[]) => string;
  put: (file: string, body: string) => void;
  commit: (stage?: boolean) => string;
  base: string;
  update: (file: string) => void;
};
function fixture(run: (fixture: Fixture) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'insignia-status-ci-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), body);
  };
  const commit = (stage = true) => {
    if (stage) git('add', '-A');
    git(
      '-c',
      'user.name=CI fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'Synthetic status fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '--initial-branch=main');
    put(state, '# Delivery state\n\n[Receipt](receipt1.json). Working behavior is recorded here.\n');
    put('docs/delivery/receipt1.json', '{}\n');
    put('docs/delivery/receipt2.json', '{}\n');
    const base = commit();
    const update = (file: string) =>
      put(
        file,
        `${readFileSync(join(cwd, file), 'utf8').replaceAll('receipt1.json', 'receipt2.json')}\nNext independent task: verify the current local preview.\n`,
      );
    run({ cwd, git, put, commit, base, update });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('actual current-progress prose edits select the bounded route', () =>
  fixture(({ cwd, base, update, commit }) => {
    update(state);
    assert.deepEqual(classifyStatusDocs({ cwd, base, head: commit() }), {
      route: 'status-docs',
      reason: 'CURRENT_DOCS_VALIDATED',
    });
  }));
test('a single status document update can qualify', () =>
  fixture(({ cwd, base, update, commit }) => {
    update(state);
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'status-docs');
  }));
test('executable, workflow, source-tree and evidence-data edits require full checks', () => {
  const mutations: ((fixture: Fixture) => void)[] = [
    ({ put }) => put('scripts/ci/changed.mts', 'export const changed=true;\n'),
    ({ put }) => put('frontend/designer/src/designer.tsx', 'export const changed=true;\n'),
    ({ put }) => put('frontend/docs/notes/new.md', 'Source-tree Markdown\n'),
    ({ put }) => put('deployment/m5-runtime/README.md', 'Packaged documentation\n'),
    ({ put }) => put('.github/workflows/changed.yml', 'name: changed\n'),
    ({ put }) => put('docs/delivery/receipt1.json', '{"runtimeInput":"changed"}\n'),
    ({ git }) => git('rm', '-q', 'docs/delivery/receipt2.json'),
  ];
  for (const mutation of mutations)
    fixture((f) => {
      f.update(state);
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit() }).route, 'full');
    });
});
test('other Markdown outside source trees selects the docs route', () => {
  const mutations: ((fixture: Fixture) => void)[] = [
    ({ put }) => put('docs/delivery/authority/owner.md', 'Owner policy changes.\n'),
    ({ put }) => put('docs/delivery/other.md', 'A new document\n'),
    ({ put }) => put('docs/delivery/evidence/m8-context-runtime/WORKLIST.md', 'Retired competing status\n'),
    ({ put }) => put('.agents/skills/note.md', 'Skill note\n'),
    ({ put }) => put('README.md', 'Readme\n'),
    ({ put }) => put(state, '# Current state\n\nRun `node scripts/ci/absent.mts`.\n'),
  ];
  for (const mutation of mutations)
    fixture((f) => {
      f.update(state);
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit() }).route, 'docs');
    });
  fixture(({ cwd, put, base, commit }) => {
    put('docs/notes.md', 'shpat_SYNTHETIC_NOT_A_REAL_SECRET\n');
    assert.throws(() => classifyStatusDocs({ cwd, base, head: commit() }), /STATUS_SECRET_REFUSED/);
  });
});
test('Markdown renames and deletes take the docs route; file-mode changes never qualify', () => {
  const mutations: [(fixture: Fixture) => void, boolean, string][] = [
    [(f) => f.git('mv', state, 'docs/delivery/renamed.md'), true, 'docs'],
    [(f) => f.git('rm', state), true, 'docs'],
    [(f) => f.git('update-index', '--chmod=+x', state), false, 'full'],
  ];
  for (const [mutation, stage, route] of mutations)
    fixture((f) => {
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit(stage) }).route, route);
    });
});
test('missing, invalid, absent and noncommit refs fail closed without using caller file lists', () =>
  fixture(({ cwd, base, git }) => {
    for (const bad of ['', undefined, 'main', '0'.repeat(40), '$(touch unexpected)', 'a'.repeat(39)]) {
      assert.equal(classifyStatusDocs({ cwd, base, head: bad, files: [state] }).route, 'full');
      assert.equal(classifyStatusDocs({ cwd, base: bad, head: base }).route, 'full');
    }
    const blob = git('rev-parse', `${base}:${state}`);
    assert.equal(classifyStatusDocs({ cwd, base, head: blob }).route, 'full');
    assert.equal(classifyStatusDocs({ cwd, base, head: base }).route, 'full');
  }));
test('an absent linked receipt fails validation rather than claiming docs success', () =>
  fixture(({ cwd, put, base, commit }) => {
    put(state, readFileSync(join(cwd, state), 'utf8').replace('receipt1.json', 'receipt9.json'));
    assert.throws(() => classifyStatusDocs({ cwd, base, head: commit() }), /STATUS_LINK_INVALID/);
  }));
test('current documents need no special status-line prefix', () =>
  fixture(({ cwd, put, base, commit }) => {
    put(state, '# Current progress\n\nComposition review is in progress.\n');
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'status-docs');
  }));
test('likely credentials are refused without printing their value', () =>
  fixture(({ cwd, put, base, commit }) => {
    const sentinel = 'shpat_SYNTHETIC_NOT_A_REAL_SECRET';
    put(state, `${readFileSync(join(cwd, state), 'utf8')}\n${sentinel}\n`);
    assert.throws(
      () => classifyStatusDocs({ cwd, base, head: commit() }),
      (error: unknown) =>
        error instanceof Error && error.message === 'STATUS_SECRET_REFUSED' && !error.message.includes(sentinel),
    );
  }));

test('the real CLI records explicit docs-only scope without emitting document contents', () =>
  fixture(({ cwd, base, update, commit }) => {
    update(state);
    const head = commit();
    const output = join(cwd, 'github-output');
    const summary = join(cwd, 'github-summary');
    const stdout = execFileSync(process.execPath, [join(root, 'scripts/ci/status-docs.mts')], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI_BASE_SHA: base,
        CI_HEAD_SHA: head,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(readFileSync(output, 'utf8'), 'route=status-docs\n');
    assert.match(readFileSync(summary, 'utf8'), /suites were \*\*not selected\*\*/);
    assert.match(readFileSync(summary, 'utf8'), /no new product or native qualification/);
    assert.equal(stdout.trim(), 'CI route: status-docs (CURRENT_DOCS_VALIDATED)');
  }));

const classifierStep = (steps: string[]) => steps.find((step) => /id: changes/.test(step)) ?? '';
function stepsOf(source: string, job: string) {
  const start = source.indexOf(`\n  ${job}:\n`);
  assert.ok(start >= 0, `missing job ${job}`);
  const next = source.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  const block = next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
  return {
    block,
    steps: block
      .slice(block.indexOf('    steps:\n'))
      .split(/(?=^ {6}- )/m)
      .slice(1),
  };
}
function classifierSafety(steps: string[], runtimePins: boolean) {
  assert.match(steps[0] ?? '', /uses: actions\/checkout@[a-f0-9]{40}/);
  assert.match(steps[0] ?? '', /fetch-depth: 0/);
  assert.match(steps[1] ?? '', /uses: actions\/setup-node@[a-f0-9]{40}/);
  const classifier = steps[2] ?? '';
  assert.match(classifier, /id: changes/);
  assert.match(classifier, /node --test scripts\/ci\/status-docs\.test\.mts/);
  assert.match(classifier, /node scripts\/ci\/status-docs\.mts/);
  if (runtimePins) assert.match(classifier, /node --test scripts\/ci\/node-runtime-pins\.test\.mts/);
  assert.match(classifier, /CI_BASE_SHA:.*github\.event\.pull_request\.base\.sha/);
  assert.match(classifier, /CI_HEAD_SHA:.*github\.event\.pull_request\.head\.sha/);
  assert.doesNotMatch(classifier, /^ {8}if:/m);
}
/** Protected database jobs run on the PG18 engine production uses, pinned by tag and digest. */
const ciPostgres = /image: docker\.io\/library\/postgres:18\.\d+-trixie@sha256:[0-9a-f]{64}\n/;
function workflowSafety(source: string, job: 'foundation' | 'durable-core' | 'runtime') {
  assert.match(source, new RegExp(`^  ${job}:`, 'm'));
  assert.match(source, /^ {2}pull_request:\s*\n {2}push:/m);
  assert.match(source, /^ {6}- 'scripts\/ci\/\*\*'$/m);
  assert.match(source, /runs-on: ubuntu-26\.04/);
  assert.match(source, /node-version-file: \.node-version$/m);
  assert.doesNotMatch(source, /node-version: /);
  if (job === 'runtime') {
    const route = stepsOf(source, 'route');
    classifierSafety(route.steps, true);
    assert.match(classifierStep(route.steps), /node scripts\/ci\/release-scope\.mts/);
    for (const name of ['qualification', 'web-backend', 'packages']) {
      const { block, steps } = stepsOf(source, name);
      assert.match(block, /^ {4}needs: route\n {4}(?:#.*\n {4})?if: needs\.route\.outputs\.route == 'full'/m);
      assert.match(block, ciPostgres);
      assert.ok(steps.length >= 4);
    }
    const qualification = stepsOf(source, 'qualification').block;
    assert.match(qualification, /run: corepack pnpm --filter @insignia\/worker test\n/);
    assert.match(qualification, /corepack pnpm db:migrate\n {10}corepack pnpm db:migrate/);
    for (const kept of [
      'scripts/release/collector.test.mts',
      'scripts/database/owner-settlement.test.mts',
      'test/webhook-metadata-boundary.test.mts',
      'apps/web/test/uninstall-authority.test.mts',
    ])
      assert.ok(qualification.includes(kept), kept);
    assert.match(stepsOf(source, 'web-backend').block, /--test-shard="\$SHARD"/);
    assert.match(
      stepsOf(source, 'packages').block,
      /if: needs\.route\.outputs\.route == 'full' && needs\.route\.outputs\.release == 'true'/,
    );
    assert.match(
      stepsOf(source, 'runtime').block,
      /needs: \[route, qualification, web-backend, packages, site\]\n {4}if: always\(\)/,
    );
    assert.match(
      stepsOf(source, 'site').block,
      /^ {4}needs: route\n(?: {4}#.*\n)* {4}if: needs\.route\.outputs\.route == 'full'\n/m,
    );
    return;
  }
  const { steps } = stepsOf(source, job === 'foundation' ? 'build' : job);
  assert.ok(steps.length >= 4);
  classifierSafety(steps, false);
  for (const step of steps.slice(3)) {
    if (job === 'foundation' && /check:source/.test(step)) {
      assert.match(step, /^ {8}if: steps\.changes\.outputs\.route == 'docs'$/m);
      continue;
    }
    assert.match(
      step,
      /^ {8}if: (?:steps\.changes\.outputs\.route == 'full'|\$\{\{ always\(\) && steps\.changes\.outputs\.route == 'full' \}\})$/m,
    );
  }
  if (job === 'foundation') {
    assert.match(source, /bash scripts\/ci\/check-workspace\.sh build\n/);
    assert.match(source, /\n {2}suites:\n[\s\S]*?needs: build\n {4}if: needs\.build\.outputs\.route == 'full'\n/);
    assert.match(source, /run: bash scripts\/ci\/check-workspace\.sh "\$SUITE"/);
  } else {
    assert.match(source, ciPostgres);
    assert.match(source, /run: corepack pnpm check:database\n/);
  }
}
test('current protected jobs retain full-route gates and required runtime boundaries', () => {
  const directory = join(root, '.github/workflows');
  for (const job of ['foundation', 'durable-core', 'runtime'] as const) {
    const sources = readdirSync(directory)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => readFileSync(join(directory, name), 'utf8'))
      .filter((source) => new RegExp(`^  ${job}:`, 'm').test(source));
    assert.equal(sources.length, 1);
    const source = sources[0];
    assert.ok(source);
    workflowSafety(source, job);
    if (job === 'runtime')
      for (const changed of [
        source.replace('run: corepack pnpm --filter @insignia/worker test', 'run: true'),
        source.replace('          corepack pnpm db:migrate\n          corepack pnpm db:migrate', '          true'),
        source.replaceAll("if: needs.route.outputs.route == 'full'", 'if: false'),
      ])
        assert.throws(() => workflowSafety(changed, job));
    else
      assert.throws(() =>
        workflowSafety(source.replaceAll("if: steps.changes.outputs.route == 'full'", 'if: false'), job),
      );
  }
});

test('every CI PostgreSQL pin names one PG18 tag and digest', () => {
  // Renovate updates these together (renovate.json). A digest-only pin is read as `latest`, so a
  // digest bump once proposed PostgreSQL 19 here (#763); the tag keeps engine majors manual.
  const files = [
    ...readdirSync(join(root, '.github/workflows'))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `.github/workflows/${name}`),
    'scripts/worker/image-runtime.test.mts',
  ];
  const pins = files.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/docker\.io\/library\/postgres[:@][^\s'"]+/g)].map(
      ([pin]) => `${file} ${pin}`,
    ),
  );
  assert.ok(pins.length >= 5, 'ci_postgres_pins_not_found');
  const values = new Set(pins.map((pin) => pin.split(' ')[1]));
  assert.equal(values.size, 1, `CI PostgreSQL pins differ:\n${pins.join('\n')}`);
  assert.match([...values][0] ?? '', /^docker\.io\/library\/postgres:18\.\d+-trixie@sha256:[0-9a-f]{64}$/);
});

test('the real current state supports prose updates with its actual local links', () =>
  fixture(({ cwd, put, commit, update }) => {
    for (const file of [state]) put(file, readFileSync(join(root, file), 'utf8'));
    for (const file of [state]) {
      const source = readFileSync(join(cwd, file), 'utf8');
      for (const match of source.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
        const target = match[1]?.split('#')[0];
        if (!target || /^[a-z]+:/i.test(target)) continue;
        const path = posix.normalize(posix.join(posix.dirname(file), target));
        if ([state].includes(path)) continue;
        if (target.endsWith('/')) put(`${path}/fixture.md`, 'Tracked fixture directory.\n');
        else put(path, 'Fixture target for actual current document link.\n');
      }
    }
    const base = commit();
    update(state);
    assert.deepEqual(classifyStatusDocs({ cwd, base, head: commit() }), {
      route: 'status-docs',
      reason: 'CURRENT_DOCS_VALIDATED',
    });
  }));

// Frontend-only changes must select the existing full foundation gate.
test('foundation includes frontend and workspace inputs and executes the frontend gate', () => {
  const workflow = readFileSync(join(root, '.github/workflows/foundation.yml'), 'utf8');
  for (const path of ['frontend/**', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version', 'Cargo.lock'])
    assert.ok(workflow.includes(`      - '${path}'`), `Missing push trigger: ${path}`);
  assert.match(
    workflow,
    /corepack pnpm --filter @insignia\/designer exec playwright install --with-deps "\$\{browsers\[@\]\}"/,
  );
  assert.match(workflow, /suite: workspace-ui\n\s+browsers: chromium firefox/);
  assert.match(workflow, /suite: storefront\n\s+shard: 1\/3\n\s+browsers: chromium firefox/);
  assert.match(workflow, /theme check --path extensions\/insignia-theme --config theme-check:theme-app-extension/);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.check, 'bash scripts/ci/check-workspace.sh');
  const workspaceChecks = readFileSync(join(root, 'scripts/ci/check-workspace.sh'), 'utf8');
  assert.match(workspaceChecks, /workspace-ui\) timed check:ui corepack pnpm check:ui/);
  assert.match(workspaceChecks, /check_workspace\(\) \{\n {2}check_workspace_static\n {2}timed check:ui/);
  assert.ok(manifest.scripts['check:ui'].includes("--filter './frontend/**' test"));
  const designer = JSON.parse(readFileSync(join(root, 'frontend/designer/package.json'), 'utf8'));
  for (const app of ['apps/web', 'apps/storefront']) {
    const appManifest = JSON.parse(readFileSync(join(root, app, 'package.json'), 'utf8'));
    assert.equal(appManifest.devDependencies.playwright, designer.devDependencies.playwright);
  }
  assert.ok(designer.scripts.build.includes('build:library'));
  assert.ok(designer.scripts.test.includes('scripts/*-check.mts'));
  assert.ok(
    readFileSync(join(root, 'frontend/designer/scripts/library-artifact-check.mts'), 'utf8').includes('dist-library'),
  );
  assert.ok(manifest.scripts.build.includes('pnpm -r build'));
});
test('the required Foundation result accepts only a successful full run or the bounded docs route', () => {
  const workflow = readFileSync(join(root, '.github/workflows/foundation.yml'), 'utf8');
  assert.deepEqual(
    [...workflow.matchAll(/^ {10}- suite: ([\w-]+)$/gm)].map((match) => match[1]),
    [
      'workspace-static',
      'workspace-ui',
      'web',
      'web',
      'storefront',
      'storefront',
      'storefront',
      'publication',
      'functions',
    ],
  );
  const gate = workflow.slice(workflow.indexOf('\n  foundation:'));
  assert.match(gate, /needs: \[build, suites\]\n {4}if: always\(\)/);
  const command = gate.split('        run: |\n')[1];
  assert.ok(command);
  for (const [route, build, suites, status] of [
    ['full', 'success', 'success', 0],
    ['full', 'success', 'failure', 1],
    ['full', 'failure', 'skipped', 1],
    ['full', 'success', 'cancelled', 1],
    ['full', 'success', 'skipped', 1],
    ['status-docs', 'success', 'skipped', 0],
    ['status-docs', 'failure', 'skipped', 1],
    ['docs', 'success', 'skipped', 0],
    ['docs', 'failure', 'skipped', 1],
    ['docs', 'success', 'success', 1],
    ['', 'success', 'skipped', 1],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', command], {
      env: { ...process.env, ROUTE: route, BUILD: build, SUITES: suites },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${route}:${build}:${suites}: ${result.stderr}`);
  }
});
test('runtime image qualification includes selected frontend and storefront source inputs', () => {
  const workflow = readFileSync(join(root, '.github/workflows/runtime.yml'), 'utf8');
  for (const path of ['frontend/**', 'apps/storefront/**'])
    assert.ok(workflow.includes(`      - '${path}'`), `Missing production bundle input: ${path}`);
});
test('the required runtime result needs packaging on every push and on release-path pull requests', () => {
  const workflow = readFileSync(join(root, '.github/workflows/runtime.yml'), 'utf8');
  const command = workflow.slice(workflow.indexOf('\n  runtime:')).split('        run: |\n')[1];
  assert.ok(command);
  for (const [event, route, release, routed, qualification, backend, packages, site, status] of [
    ['push', 'full', 'true', 'success', 'success', 'success', 'success', 'success', 0],
    ['push', 'full', 'true', 'success', 'success', 'success', 'success', 'failure', 1],
    ['push', 'full', 'true', 'success', 'success', 'success', 'success', 'skipped', 1],
    ['push', 'full', 'true', 'success', 'success', 'success', 'skipped', 'success', 1],
    ['push', 'full', 'false', 'success', 'success', 'success', 'skipped', 'success', 1],
    ['pull_request', 'full', 'false', 'success', 'success', 'success', 'skipped', 'success', 0],
    ['pull_request', 'full', 'false', 'success', 'success', 'success', 'skipped', 'failure', 1],
    ['pull_request', 'full', 'false', 'success', 'success', 'success', 'skipped', 'skipped', 1],
    ['pull_request', 'full', 'true', 'success', 'success', 'success', 'skipped', 'success', 1],
    ['pull_request', 'full', 'true', 'success', 'success', 'failure', 'success', 'success', 1],
    ['pull_request', 'full', 'false', 'success', 'failure', 'success', 'skipped', 'success', 1],
    ['pull_request', 'docs', 'false', 'success', 'skipped', 'skipped', 'skipped', 'skipped', 0],
    ['push', 'status-docs', 'true', 'success', 'skipped', 'skipped', 'skipped', 'skipped', 0],
    ['push', 'docs', 'true', 'success', 'skipped', 'skipped', 'skipped', 'success', 1],
    ['pull_request', 'docs', 'false', 'failure', 'skipped', 'skipped', 'skipped', 'skipped', 1],
    ['pull_request', '', '', 'failure', 'skipped', 'skipped', 'skipped', 'skipped', 1],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', command], {
      env: {
        ...process.env,
        EVENT: event,
        ROUTE: route,
        RELEASE: release,
        ROUTED: routed,
        QUALIFICATION: qualification,
        BACKEND: backend,
        PACKAGES: packages,
        SITE: site,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${event}:${route}:${release}:${packages}:${site}: ${result.stderr}`);
  }
});
const appImages = ['web', 'worker', 'verifier', 'heartbeat', 'inspector-host'];
const allImages = [...appImages, 'site'];
test('every full runtime route builds the site image and main pushes keep its archive', () => {
  const workflow = readFileSync(join(root, '.github/workflows/runtime.yml'), 'utf8');
  assert.ok(workflow.includes("      - 'apps/site/**'\n"), 'site changes must trigger runtime on main');
  const site = workflow.slice(workflow.indexOf('\n  site:'), workflow.indexOf('\n  runtime:'));
  assert.match(site, /\n {4}needs: route\n/);
  // Pull requests that touch only apps/site still build and smoke-test it: no release-scope gate.
  assert.match(site, /\n {4}if: needs\.route\.outputs\.route == 'full'\n/);
  assert.match(site, /docker build --iidfile "\$out\/image\.id" apps\/site\n/);
  assert.match(site, /skopeo copy --quiet --preserve-digests "oci-archive:/);
  assert.match(
    site,
    /if: env\.KEEP_RUNTIME_ARCHIVES == 'true'\n[^\n]*upload-artifact[^\n]*\n {8}with:\n {10}name: site-image-\$\{\{ github\.run_id \}\}-/,
  );
  assert.match(workflow, /\n {4}needs: \[route, qualification, web-backend, packages, site\]\n/);
});
/** The `run: |` script of the named step, as the runner gets it (indentation kept; bash ignores it). */
function runOf(source: string, step: string) {
  const at = source.indexOf(`- name: ${step}\n`);
  assert.ok(at >= 0, `missing step ${step}`);
  const marker = '        run: |\n';
  const body = source.slice(source.indexOf(marker, at) + marker.length);
  const lines: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim() && !line.startsWith('          ')) break;
    lines.push(line);
  }
  return lines.join('\n');
}
function lineWith(source: string, needle: string) {
  const lines = source.split('\n').filter((line) => line.includes(needle));
  assert.equal(lines.length, 1, needle);
  return lines[0] as string;
}
/** A bash function definition from `start` up to the first line equal to `end`. */
function bashFunction(source: string, start: string, end: string) {
  const at = source.indexOf(start);
  assert.ok(at >= 0, start);
  const stop = source.indexOf(end, at);
  assert.ok(stop > at, end);
  return source.slice(at, stop + end.length);
}
function bash(script: string, env: Record<string, string>, cwd = '/') {
  return spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}
function stubbed(command: string, body: string) {
  const bin = mkdtempSync(join(tmpdir(), 'insignia-stub-'));
  writeFileSync(join(bin, command), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return { bin, PATH: `${bin}:${process.env.PATH}` };
}
test('custody publishes all six images under sha-<commit>', () => {
  const workflow = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  assert.match(
    workflow,
    /pattern: '\{m5-web-image,m5-024-worker-image,release-verifier,operations-runtime,artwork-inspector,site-image\}-\$\{\{ github\.event\.workflow_run\.id \}\}-\*'/,
  );
  assert.match(workflow, /app_tags=\("sha-\$SOURCE_SHA" "\$SOURCE_SHA"\)/);
  for (const name of appImages)
    assert.match(workflow, new RegExp(`\\n {10}push ${name} \\S+ "\\$\\{app_tags\\[@\\]\\}"\\n`));
  assert.match(workflow, /\n {10}push site site-image\.tar "sha-\$SOURCE_SHA"\n/);
  const push = runOf(workflow, 'Push archives to GHCR with preserved digests');
  for (const file of [
    'web-image.tar',
    'worker-image.tar',
    'verifier-image.tar',
    'heartbeat-image.tar',
    'inspector.tar',
    'site-image.tar',
  ])
    assert.ok(push.includes(` ${file}`), `custody must require ${file}`);
  // A full-route run (packaging or site job succeeded in any attempt) without archives fails.
  assert.ok(push.includes('actions/runs/$RUN_ID/jobs?filter=all'));
  assert.ok(push.includes('"Runtime / release packages and images"') && push.includes('"Runtime / site image"'));
  assert.match(push, /if \[ "\$built" != 0 \]; then\n[^\n]*::error::[^\n]*\n {14}exit 1/);
  assert.ok(push.indexOf('$built') < push.indexOf('skopeo login'));
});
test('the site checksum written by runtime verifies where custody downloads it', () => {
  const runtime = readFileSync(join(root, '.github/workflows/runtime.yml'), 'utf8');
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const write = lineWith(runtime, 'site-image.tar > site-image.tar.sha256');
  const verify = lineWith(images, 'sha256sum -c site-image.tar.sha256');
  const work = mkdtempSync(join(tmpdir(), 'insignia-site-sum-'));
  try {
    const out = join(work, 'runtime-runner', 'insignia-site-artifact');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'site-image.tar'), 'qualified bytes');
    assert.equal(bash(write, { out }, work).status, 0);
    // The artifact arrives on another runner, in another directory.
    const dir = join(work, 'custody-runner', 'images');
    const artifact = join(dir, 'site-image-77-1');
    mkdirSync(artifact, { recursive: true });
    for (const file of ['site-image.tar', 'site-image.tar.sha256'])
      writeFileSync(join(artifact, file), readFileSync(join(out, file)));
    rmSync(join(work, 'runtime-runner'), { recursive: true });
    const ok = bash(verify, { dir });
    assert.equal(ok.status, 0, ok.stderr);
    writeFileSync(join(artifact, 'site-image.tar'), 'tampered bytes');
    assert.notEqual(bash(verify, { dir }).status, 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
test('custody keeps only the newest attempt of each archive after re-running failed jobs', () => {
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const script = runOf(images, 'Keep the newest attempt of each archive');
  const temp = mkdtempSync(join(tmpdir(), 'insignia-attempts-'));
  try {
    const dir = join(temp, 'images');
    const present = [
      'site-image-77-1',
      'm5-web-image-77-1',
      'm5-web-image-77-2',
      'release-verifier-77-3',
      'release-verifier-77-10',
      'operations-runtime-77-2',
    ];
    for (const name of present) mkdirSync(join(dir, name), { recursive: true });
    const result = bash(script, { RUNNER_TEMP: temp, RUN_ID: '77' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(dir).sort(), [
      'm5-web-image-77-2',
      'operations-runtime-77-2',
      'release-verifier-77-10',
      'site-image-77-1',
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test(':main is serialized, converges on the newest complete commit and checks all six first', () => {
  const workflow = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const job = workflow.slice(workflow.indexOf('\n  main:\n'));
  assert.match(job, /\n {4}needs: images\n/);
  assert.match(job, /\n {4}concurrency:\n {6}group: insignia-images-main\n {6}cancel-in-progress: false\n/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('\n  main:\n')), /:main"|docker:\/\/\$ref:main/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('\n  main:\n')), /\n {4}concurrency:/);
  const script = runOf(job, 'Tag the images :main');
  assert.ok(script.includes(`names=(${allImages.join(' ')})`));
  assert.match(
    script,
    /for sha in \$\(git rev-list --first-parent -n 50 HEAD\); do\n {12}if has_all "\$sha"; then target=\$sha; break; fi/,
  );
  assert.ok(script.indexOf('want[$name]=') < script.indexOf('"docker://$ref:main"'));
  assert.match(script, /"docker:\/\/\$ref:sha-\$target" "docker:\/\/\$ref:main"/);
});
test('a missing image tag counts as missing; any other registry error fails', () => {
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  const skopeo = stubbed(
    'skopeo',
    `ref="\${*: -1}"
case $ref in
  *missing*) echo "Error: reading manifest $ref: manifest unknown" >&2; exit 1 ;;
  *boom*) echo "Error: pinging container registry ghcr.io: connection refused" >&2; exit 1 ;;
  *) echo '{}' ;;
esac`,
  );
  const curl = stubbed(
    'curl',
    `url="\${*: -1}"
case $url in
  *boom*) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
  *missing*) printf 404 ;;
  *broken*) printf 500 ;;
  *) printf 200 ;;
esac`,
  );
  try {
    const custody = [
      'owner=o',
      lineWith(images, '          names=(web worker'),
      bashFunction(images, '          exists() {', '\n          }\n'),
      lineWith(images, '          has_all() {'),
      'if has_all "$1"; then echo complete; else echo incomplete; fi',
    ].join('\n');
    const releaseCheck = [
      'say() { echo "$*"; }',
      'IMAGES="ghcr.io/o/a ghcr.io/o/b"; COMMIT_TAG="sha-{sha}"; accept=x',
      'declare -A pull=([o/a]=t [o/b]=t)',
      bashFunction(release, '          has_all() {', '\n          }\n'),
      'if has_all "$1"; then echo complete; else echo incomplete; fi',
    ].join('\n');
    for (const [script, PATH] of [
      [custody, skopeo.PATH],
      [releaseCheck, curl.PATH],
    ] as const) {
      const run = (commit: string) =>
        spawnSync('bash', ['-c', `set -euo pipefail\n${script}`, 'check', commit], {
          env: { ...process.env, PATH },
          encoding: 'utf8',
        });
      assert.equal(run('good').stdout.trim(), 'complete');
      assert.equal(run('missing').stdout.trim(), 'incomplete');
      assert.equal(run('missing').status, 0);
      assert.notEqual(run('boom').status, 0);
      assert.doesNotMatch(run('boom').stdout, /incomplete/);
      if (script === releaseCheck) assert.notEqual(run('broken').status, 0);
    }
  } finally {
    rmSync(skopeo.bin, { recursive: true, force: true });
    rmSync(curl.bin, { recursive: true, force: true });
  }
});
test('the site smoke test fails clearly when /healthz never answers', () => {
  const runtime = readFileSync(join(root, '.github/workflows/runtime.yml'), 'utf8');
  const script = runOf(runtime, 'Build and smoke-test the site image');
  assert.match(
    script,
    /if \[ -z "\$healthy" \]; then\n {12}echo "::error::[^"]*healthz[^"]*"\n[\s\S]*?exit 1\n {10}fi/,
  );
});
test('one release workflow releases the app and the site together', () => {
  const workflows = join(root, '.github/workflows');
  const files = readdirSync(workflows);
  for (const gone of ['release-site.yml', 'site-image.yml']) assert.ok(!files.includes(gone), `${gone} must be gone`);
  for (const file of files) {
    const body = readFileSync(join(workflows, file), 'utf8');
    assert.doesNotMatch(
      body,
      /release-site|site-stable|site-v\*/,
      `${file} must not refer to the retired site release`,
    );
  }
  const release = readFileSync(join(workflows, 'release.yml'), 'utf8');
  const images = (release.match(/\n {2}IMAGES: >-\n((?: {4}\S+\n)+)/)?.[1] ?? '').trim().split(/\s+/);
  assert.deepEqual(
    images,
    allImages.map((name) => `ghcr.io/optidigi/insignia-${name}`),
  );
  assert.match(release, /\n {2}COMMIT_TAG: sha-\{sha\}\n/);
  assert.match(release, /\n {2}APP_PATHS: ""\n/);
  assert.match(release, /\n {2}STABLE_GIT_TAG: stable\n/);
  assert.match(release, /\n {4}tags: \["v\*"\]\n/);
  assert.match(release, /\n {2}group: release\n/);
  // Walking back needs the whole set: a commit missing any image (or its sha- tag) is skipped.
  assert.match(release, /has_all\(\) \{\n {12}local image repo code\n {12}for image in \$IMAGES; do/);
  assert.match(release, /if has_all "\$c"; then found=\$c; break; fi/);
});
test('custody reads a just-pushed tag again while GHCR shows it unknown or stale, then gives up', () => {
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const functions = [...images.matchAll(/\n {10}pushed_digest\(\) \{\n[\s\S]*?\n {10}\}\n/g)].map(([body]) => body);
  assert.equal(functions.length, 2);
  assert.equal(functions[0], functions[1]);
  assert.match(images, /\n {14}pushed=\$\(pushed_digest "\$ref" "\$expected"\)\n/);
  assert.match(images, /\n {12}moved=\$\(pushed_digest "\$ref:main" "\$\{want\[\$name\]\}"\)\n/);
  const temp = mkdtempSync(join(tmpdir(), 'insignia-pushed-'));
  // The stub answers "manifest unknown" for the first UNKNOWN reads, then the old manifest for the
  // next STALE reads, then the new one.
  const skopeo = stubbed(
    'skopeo',
    `count=$(( $(cat "$RUNNER_TEMP/count" 2>/dev/null || echo 0) + 1 )); echo "$count" > "$RUNNER_TEMP/count"
if (( count <= UNKNOWN )); then echo "manifest unknown" >&2; exit 1; fi
if (( count <= UNKNOWN + STALE )); then printf '{"old":1}'; else printf '{"new":1}'; fi`,
  );
  writeFileSync(join(skopeo.bin, 'sleep'), '#!/usr/bin/env bash\necho "$1" >> "$RUNNER_TEMP/sleeps"\n', {
    mode: 0o755,
  });
  const digest = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;
  try {
    const run = (unknown: number, stale: number) => {
      rmSync(join(temp, 'count'), { force: true });
      rmSync(join(temp, 'sleeps'), { force: true });
      return bash(`${functions[0]}\npushed_digest ghcr.io/o/insignia-web:sha-1 ${digest('{"new":1}')}`, {
        PATH: skopeo.PATH,
        RUNNER_TEMP: temp,
        UNKNOWN: String(unknown),
        STALE: String(stale),
      });
    };
    const reads = () => readFileSync(join(temp, 'count'), 'utf8').trim();
    const sleeps = () => readFileSync(join(temp, 'sleeps'), 'utf8').trim().split('\n');
    const late = run(2, 2);
    assert.equal(late.status, 0, late.stderr);
    assert.equal(late.stdout.trim(), digest('{"new":1}'));
    assert.equal(reads(), '5');
    assert.deepEqual(sleeps(), ['3', '6', '9', '12']);
    // Still stale after five reads: the old digest goes back to the caller, whose check fails.
    const stale = run(0, 9);
    assert.equal(stale.status, 0, stale.stderr);
    assert.equal(stale.stdout.trim(), digest('{"old":1}'));
    assert.equal(reads(), '5');
    const gone = run(9, 0);
    assert.notEqual(gone.status, 0);
    assert.match(gone.stderr, /::error::Cannot read ghcr\.io\/o\/insignia-web:sha-1 after pushing it/);
    assert.equal(reads(), '5');
    const first = run(0, 0);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(reads(), '1');
    assert.throws(() => readFileSync(join(temp, 'sleeps')), /ENOENT/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(skopeo.bin, { recursive: true, force: true });
  }
});
