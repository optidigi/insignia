import assert from 'node:assert/strict';
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { archiveJobs } from './release-source.mts';
import { classifyStatusDocs } from './status-docs.mts';
import { shardFiles, weightOf } from './test-shard.mts';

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
test('prose about bearer values passes; an Authorization bearer token is refused', () => {
  fixture(({ cwd, put, base, commit }) => {
    put(
      state,
      '# Current progress\n\nRedacted fixtures exclude bearer tokens; a guest capability is a bearer value.\n',
    );
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'docs');
  });
  fixture(({ cwd, put, base, commit }) => {
    put(state, '# Current progress\n\nAuthorization: Bearer SYNTHETICxNOTxAxREALxTOKEN0123\n');
    assert.throws(() => classifyStatusDocs({ cwd, base, head: commit() }), /STATUS_SECRET_REFUSED/);
  });
});
test('likely credentials are refused without printing their value', () =>
  fixture(({ cwd, put, base, commit }) => {
    const sentinel = 'shpat_SYNTHETIC_NOT_A_REAL_SECRET';
    put(state, `${readFileSync(join(cwd, state), 'utf8')}\n${sentinel}\n`);
    assert.throws(
      () => classifyStatusDocs({ cwd, base, head: commit() }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === `STATUS_SECRET_REFUSED ${JSON.stringify(state)}` &&
        !error.message.includes(sentinel),
    );
  }));

test('a Markdown path with a control character takes the full route', () =>
  fixture(({ put, cwd, base, commit }) => {
    put('a\n::warning::injected\n.md', 'shpat_SYNTHETIC_NOT_A_REAL_SECRET\n');
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'full');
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
    assert.equal(readFileSync(output, 'utf8'), 'route=docs\n');
    assert.match(readFileSync(summary, 'utf8'), /suites were \*\*not selected\*\*/);
    assert.equal(stdout.trim(), 'CI route: docs (PROSE_ONLY)');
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
const postgresPin = /public\.ecr\.aws\/docker\/library\/postgres:18\.\d+-trixie@sha256:[0-9a-f]{64}/;
const ciPostgres = new RegExp(`image: ${postgresPin.source}\\n`);
const ciPath = join(root, '.github/workflows/ci.yml');
/** Job ids of a workflow, in order. */
function jobIds(source: string) {
  return [...source.slice(source.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z-]+):$/gm)].map((match) => match[1]);
}
function workflowSafety(source: string) {
  // Every pull request, merge group and main push runs; the route, not a path filter, skips work.
  assert.match(source, /\non:\n {2}pull_request:\n {2}merge_group:\n {2}push:\n {4}branches: \[main\]\n\n/);
  assert.doesNotMatch(source, /^ {4}paths(?:-ignore)?:/m);
  assert.match(source, /runs-on: ubuntu-26\.04/);
  assert.doesNotMatch(source, /runs-on: (?!ubuntu-26\.04)/);
  assert.match(source, /node-version-file: \.node-version$/m);
  assert.doesNotMatch(source, /node-version: /);
  // One build: later jobs restore it, none rebuilds.
  assert.doesNotMatch(source, /pnpm (?:-r )?build\b/);
  const build = stepsOf(source, 'build');
  classifierSafety(build.steps, true);
  const classifier = classifierStep(build.steps);
  assert.match(classifier, /node scripts\/ci\/release-scope\.mts/);
  assert.match(classifier, /CI_BASE_SHA:.*github\.event\.merge_group\.base_sha/);
  assert.match(classifier, /CI_HEAD_SHA:.*github\.event\.merge_group\.head_sha/);
  // Only a full-route push can reuse its merge-group run; every later step follows the final route.
  const route = build.steps[3] ?? '';
  assert.match(route, /id: route\n/);
  assert.doesNotMatch(route, /^ {8}if:/m);
  assert.match(route, /if \[ "\$GITHUB_EVENT_NAME:\$ROUTE" = push:full \]; then/);
  assert.match(route, /--reuse --wait \d+\)/);
  assert.match(build.block, /^ {6}route: \$\{\{ steps\.route\.outputs\.route \}\}$/m);
  assert.match(build.block, /^ {6}actions: read\b/m);
  for (const step of build.steps.slice(4)) {
    if (/check:source/.test(step)) {
      assert.match(step, /^ {8}if: steps\.route\.outputs\.route == 'docs'$/m);
      continue;
    }
    // A reused push only keeps the marker naming the run whose archives images.yml publishes.
    if (/release-source/.test(step)) {
      assert.match(step, /^ {8}if: steps\.route\.outputs\.route == 'reused'$/m);
      continue;
    }
    assert.match(step, /^ {8}if: steps\.route\.outputs\.route == 'full'$/m);
  }
  assert.match(build.block, /bash scripts\/ci\/check-workspace\.sh build\n/);
  for (const name of [
    'suites',
    'database',
    'postgres-tools',
    'qualification',
    'web-backend',
    'packages',
    'web-images',
    'site',
  ]) {
    const { block } = stepsOf(source, name);
    assert.match(
      block,
      ['packages', 'web-images'].includes(name)
        ? /^ {4}needs: build\n(?: {4}#.*\n)* {4}if: needs\.build\.outputs\.route == 'full' && needs\.build\.outputs\.release == 'true'\n/m
        : /^ {4}needs: build\n(?: {4}#.*\n)* {4}if: needs\.build\.outputs\.route == 'full'\n/m,
      name,
    );
    if (name !== 'site') {
      assert.match(block, /name: workspace-build-\$\{\{ github\.sha \}\}\n/, name);
      assert.match(block, /run: tar -xzf "\$RUNNER_TEMP\/workspace-build\.tar\.gz"\n/, name);
    }
    if (!['suites', 'postgres-tools', 'site'].includes(name)) assert.match(block, ciPostgres, name);
  }
  assert.match(stepsOf(source, 'suites').block, /run: bash scripts\/ci\/check-workspace\.sh "\$SUITE"/);
  assert.match(stepsOf(source, 'web-backend').block, /node --test --test-concurrency=4 --test-shard="\$SHARD"/);
  const database = stepsOf(source, 'database').block;
  assert.match(database, /run: corepack pnpm check:database\n/);
  assert.match(database, /dbmate --no-dump-schema --migrations-dir packages\/database\/migrations rollback\n/);
  assert.match(
    database,
    /INSIGNIA_REQUIRE_POSTGRES_TEST: '1'\n {8}run: node --test scripts\/operations\/guarded-migration\.test\.mts\n/,
  );
  // These tests skip without PostgreSQL 18 programs; the required flag makes a missing tool fail instead.
  const tools = stepsOf(source, 'postgres-tools').block;
  for (const name of ['BACKUP_PG_TOOLS', 'INSIGNIA_PG_BIN'])
    assert.ok(tools.includes(`\n      ${name}: /usr/lib/postgresql/18/bin\n`), name);
  assert.match(tools, /\n {6}INSIGNIA_REQUIRE_PG_TOOLS_TEST: '1'\n/);
  for (const command of [
    'node --test scripts/operations/backup-integration.test.mts',
    'node test-fixtures/shop-erasure-operator/rehearse.mts',
    'node --test --test-concurrency=1 test-fixtures/shop-erasure-operator/*.test.mts',
    'node scripts/database/isolated.mts -- corepack pnpm --filter @insignia/database exec vitest run test/shop-privacy-uninstall-window-rehearsal.test.ts',
    'node --test scripts/database/isolated.test.mts',
  ]) {
    const step = stepsOf(source, 'postgres-tools').steps.find((item) => item.includes(`        run: ${command}\n`));
    assert.ok(step && !/^ {8}(if|continue-on-error):/m.test(step), command);
  }
  const packages = stepsOf(source, 'packages').block;
  assert.match(packages, /--entrypoint \/srv\/insignia\/bin\/dbmate "\$image_id" --version \| grep -qx/);
  assert.match(packages, /scripts\/operations\/guarded-migration\.mts 1 "\$first" --dry-run \| grep -qx 'ROLLBACK;'/);
  const qualification = stepsOf(source, 'qualification').block;
  assert.match(qualification, /run: corepack pnpm --filter @insignia\/worker test\n/);
  // Migration idempotence is the database job's (check:database migrates twice); runtime jobs migrate once.
  assert.match(qualification, /run: corepack pnpm db:migrate\n/);
  assert.equal(
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['check:database'],
    'corepack pnpm db:migrate && corepack pnpm db:migrate && corepack pnpm test:database',
  );
  for (const kept of ['scripts/release/collector.test.mts', 'scripts/database/owner-settlement.test.mts'])
    assert.ok(qualification.includes(kept), kept);
  // web-backend runs every apps/web non-browser test, including the webhook quarantine and uninstall authority tests.
  const backend = stepsOf(source, 'web-backend').block;
  assert.ok(backend.includes("find test -type f -name '*.test.mts' ! -name '*browser*'"));
  for (const kept of ['webhook-metadata-boundary.test.mts', 'uninstall-authority.test.mts'])
    assert.ok(existsSync(join(root, 'apps/web/test', kept)), kept);
  // The gate needs every other job, so none can fail or be cancelled unseen.
  const work = jobIds(source).filter((id) => id !== 'ci');
  assert.match(
    stepsOf(source, 'ci').block,
    new RegExp(`\\n {4}needs: \\[${work.join(', ')}\\]\\n {4}if: always\\(\\)\\n`),
  );
}
test('the one CI workflow keeps full-route gates, one shared build and the database and runtime boundaries', () => {
  const directory = join(root, '.github/workflows');
  assert.deepEqual(readdirSync(directory).sort(), ['ci.yml', 'images.yml', 'release.yml']);
  const source = readFileSync(ciPath, 'utf8');
  workflowSafety(source);
  for (const changed of [
    source.replace('run: corepack pnpm --filter @insignia/worker test', 'run: true'),
    source.replace('run: corepack pnpm db:migrate\n', 'run: true\n'),
    source.replace('      - run: corepack pnpm check:database\n', ''),
    source.replace('run: node --test scripts/operations/backup-integration.test.mts', 'run: true'),
    source.replace('      - name: Operator shop erasure admission\n', '$&        if: false\n'),
    source.replace("INSIGNIA_REQUIRE_PG_TOOLS_TEST: '1'", "INSIGNIA_REQUIRE_PG_TOOLS_TEST: '0'"),
    source.replaceAll("if: needs.build.outputs.route == 'full'", 'if: false'),
    source.replaceAll("if: steps.route.outputs.route == 'full'", 'if: false'),
    source.replace('push:full ]; then', 'push:docs ]; then'),
    source.replace('needs: [build, suites, database, ', 'needs: [build, suites, '),
    source.replace('  merge_group:\n', ''),
    source.replace('    branches: [main]\n', "    branches: [main]\n    paths: ['apps/**']\n"),
  ])
    assert.throws(() => workflowSafety(changed));
});
test('every CI PostgreSQL pin names one PG18 tag and digest', () => {
  // Renovate updates these together (renovate.json). A digest-only pin is read as `latest`, so a
  // digest bump once proposed PostgreSQL 19 here (#763); the tag keeps engine majors manual.
  const workflows = readdirSync(join(root, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `.github/workflows/${name}`);
  const pins = workflows.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/^\s*image: (\S*\bpostgres[:@]\S+)$/gm)].map(([, pin]) => pin),
  );
  assert.ok(pins.length >= 5, 'ci_postgres_pins_not_found');
  const workerFixture = readFileSync(join(root, 'scripts/worker/image-runtime.test.mts'), 'utf8');
  const workerPin = /'(\S*\bpostgres[:@][^\s']+)'/.exec(workerFixture)?.[1];
  assert.ok(workerPin, 'worker_postgres_pin_not_found');
  assert.deepEqual([...new Set(pins)], [workerPin], 'CI PostgreSQL pins must match the worker fixture');
  assert.match(workerPin, new RegExp(`^${postgresPin.source}$`));
});

test('CI runs the frontend gate and the browser suites with their pinned tools', () => {
  const workflow = readFileSync(ciPath, 'utf8');
  assert.match(
    workflow,
    /corepack pnpm --filter @insignia\/designer exec playwright install --with-deps "\$\{browsers\[@\]\}"/,
  );
  // The empty-apt-source repair (actions/runner-images#15501) must run before Playwright calls apt.
  assert.ok(
    workflow.indexOf('sudo bash scripts/ci/repair-apt-sources.sh') > 0 &&
      workflow.indexOf('sudo bash scripts/ci/repair-apt-sources.sh') <
        workflow.indexOf('exec playwright install --with-deps'),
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
});
test('storefront shards run every test file exactly once and split the slow browser files evenly', () => {
  const files = readdirSync(join(root, 'apps/storefront/test'))
    .filter((file) => file.endsWith('.test.mts'))
    .map((file) => `test/${file}`);
  const shards = [1, 2, 3].map((index) => shardFiles(files, index, 3));
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  const loads = shards.map((shard) => shard.reduce((sum, file) => sum + weightOf(file), 0));
  assert.ok(Math.max(...loads) <= 1.25 * Math.min(...loads), `unbalanced storefront shards: ${loads.join(', ')}`);
  assert.throws(() => shardFiles(files, 4, 3), /Invalid shard 4\/3/);
  const workspaceChecks = readFileSync(join(root, 'scripts/ci/check-workspace.sh'), 'utf8');
  assert.match(workspaceChecks, /node \.\.\/\.\.\/scripts\/ci\/test-shard\.mts "\$SHARD" test\/\*\.test\.mts/);
});
test('the ci gate passes only when every job the route selected succeeded and the rest were skipped', () => {
  const command = runOf(readFileSync(ciPath, 'utf8'), 'Require every job the route selected');
  const all = (result: string) =>
    Object.fromEntries(
      [
        'build',
        'suites',
        'database',
        'postgres-tools',
        'qualification',
        'web-backend',
        'packages',
        'web-images',
        'site',
      ].map((job) => [job, { result: job === 'build' ? 'success' : result }]),
    );
  const full = (packages: string, changes: Record<string, string> = {}) => {
    const needs = { ...all('success'), packages: { result: packages }, 'web-images': { result: packages } } as Record<
      string,
      { result: string }
    >;
    for (const [job, result] of Object.entries(changes)) needs[job] = { result };
    return needs;
  };
  for (const [event, route, release, needs, status] of [
    ['pull_request', 'full', 'false', full('skipped'), 0],
    ['merge_group', 'full', 'false', full('skipped'), 1],
    ['merge_group', 'full', 'true', full('success'), 0],
    ['merge_group', 'full', 'true', full('success', { 'web-images': 'skipped' }), 1],
    ['pull_request', 'full', 'true', full('success'), 0],
    ['pull_request', 'full', 'true', full('success', { 'web-images': 'failure' }), 1],
    ['push', 'full', 'true', full('success'), 0],
    ['push', 'full', 'false', full('skipped'), 1],
    ['push', 'full', 'true', full('skipped'), 1],
    ['push', 'full', 'true', full('success', { site: 'failure' }), 1],
    ['push', 'full', 'true', full('success', { site: 'skipped' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { suites: 'cancelled' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { database: 'failure' }), 1],
    ['pull_request', 'full', 'false', full('skipped', { 'postgres-tools': 'failure' }), 1],
    ['pull_request', 'full', 'false', full('success'), 1],
    ['pull_request', 'full', 'false', full('skipped', { build: 'failure' }), 1],
    ['pull_request', 'docs', 'false', all('skipped'), 0],
    // A push whose merge-group run already qualified and packaged the commit runs only build.
    ['push', 'reused', 'true', all('skipped'), 0],
    ['push', 'reused', 'true', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['push', 'reused', 'true', { ...all('skipped'), suites: { result: 'success' } }, 1],
    ['merge_group', 'reused', 'true', all('skipped'), 1],
    ['pull_request', 'reused', 'false', all('skipped'), 1],
    ['push', 'docs', 'true', all('skipped'), 0],
    ['pull_request', 'status-docs', 'false', all('skipped'), 1],
    ['push', 'docs', 'true', { ...all('skipped'), site: { result: 'success' } }, 1],
    ['pull_request', 'docs', 'false', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['pull_request', '', '', { ...all('skipped'), build: { result: 'failure' } }, 1],
    ['pull_request', 'full', 'false', { ...all('skipped'), build: { result: 'cancelled' } }, 1],
    ['pull_request', 'docs', 'false', {}, 1],
    ['pull_request', 'docs', 'false', 'not json', 1],
    ['pull_request', 'docs', 'false', { build: { result: 'success' } }, 1],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', command], {
      env: {
        ...process.env,
        EVENT: event,
        ROUTE: route,
        RELEASE: release,
        NEEDS: typeof needs === 'string' ? needs : JSON.stringify(needs),
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${event}:${route}:${release}:${JSON.stringify(needs)}: ${result.stdout}`);
  }
});
const appImages = ['web', 'worker', 'verifier', 'heartbeat', 'inspector-host'];
const allImages = [...appImages, 'site'];
test('every full route builds the site image and main pushes keep its archive', () => {
  const workflow = readFileSync(ciPath, 'utf8');
  const site = workflow.slice(workflow.indexOf('\n  site:'), workflow.indexOf('\n  ci:'));
  assert.match(site, /\n {4}needs: build\n/);
  // Pull requests that touch only apps/site still build and smoke-test it: no release-scope gate.
  assert.match(site, /\n {4}if: needs\.build\.outputs\.route == 'full'\n/);
  assert.match(site, /bash scripts\/ci\/docker-build\.sh --iidfile "\$out\/image\.id" apps\/site\n/);
  assert.match(site, /skopeo copy --quiet --preserve-digests "oci-archive:/);
  assert.match(
    site,
    /if: env\.KEEP_RUNTIME_ARCHIVES == 'true'\n[^\n]*upload-artifact[^\n]*\n {8}with:\n {10}name: site-image-\$\{\{ github\.run_id \}\}-/,
  );
});
test('custody follows the CI workflow and the job names it reads', () => {
  const workflow = readFileSync(ciPath, 'utf8');
  const images = readFileSync(join(root, '.github/workflows/images.yml'), 'utf8');
  const name = workflow.match(/^name: (.+)$/m)?.[1];
  assert.equal(name, 'CI');
  assert.match(
    images,
    new RegExp(`\\n {4}workflows: \\[${name}\\]\\n {4}types: \\[completed\\]\\n {4}branches: \\[main\\]\\n`),
  );
  assert.match(
    images,
    /if: github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push'/,
  );
  // The archive source is chosen by the shared rule, which names exactly the jobs that keep archives.
  const jobNames = ['packages', 'web-images', 'site'].map(
    (job) => stepsOf(workflow, job).block.match(/^ {4}name: (.+)$/m)?.[1],
  );
  assert.deepEqual(jobNames, [...archiveJobs]);
  assert.match(images, /run-id: \$\{\{ steps\.source\.outputs\.run-id \}\}\n/);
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
    /pattern: '\{m5-web-image,m5-024-worker-image,release-verifier,operations-runtime,artwork-inspector,site-image\}-\$\{\{ steps\.source\.outputs\.run-id \}\}-\*'/,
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
  // Only a docs-route push has no source (release-source.mts refuses everything else); a source run
  // whose archives cannot be downloaded fails.
  assert.match(push, /if \[ -z "\$RUN_ID" \]; then\n[^\n]*nothing pushed[^\n]*\n {12}exit 0/);
  assert.match(push, /-name '\*-image\.tar'[^\n]*\n[^\n]*::error::[^\n]*\n {12}exit 1/);
  assert.ok(push.indexOf('-z "$RUN_ID"') < push.indexOf('skopeo login'));
});
test('the site checksum written by CI verifies where custody downloads it', () => {
  const runtime = readFileSync(ciPath, 'utf8');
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
  const runtime = readFileSync(ciPath, 'utf8');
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
  // Only a person or a v* tag releases. A schedule would release past a rollback and skip the promote check.
  assert.match(
    release,
    /\non:\n {2}workflow_dispatch:\n {4}inputs:\n {6}commit:\n(?: {8}.+\n)+ {2}push:\n {4}tags: \["v\*"\]\n\npermissions:\n/,
  );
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

test('packages.microsoft.com apt sources are disabled, whatever their format, and others are left alone', () => {
  const apt = mkdtempSync(join(tmpdir(), 'insignia-apt-'));
  try {
    const dir = join(apt, 'sources.list.d');
    mkdirSync(dir);
    const files = {
      'microsoft-prod.list':
        'deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
      'azure-cli.sources': 'Types: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\nSuites: resolute\n',
      'ubuntu.sources': 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nSuites: resolute\n',
      'other.list':
        '# deb https://packages.microsoft.com/repos/edge stable main\ndeb https://example.invalid stable main\n',
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const repair = () =>
      execFileSync('bash', [join(root, 'scripts/ci/repair-apt-sources.sh'), apt], { encoding: 'utf8' });

    const output = repair();
    for (const name of ['microsoft-prod.list', 'azure-cli.sources'] as const) {
      assert.ok(output.includes(`::notice::disabled ${join(dir, name)} `), output);
      assert.throws(() => readFileSync(join(dir, name)), /ENOENT/);
      assert.equal(readFileSync(join(dir, `${name}.disabled`), 'utf8'), files[name]);
    }
    for (const name of ['ubuntu.sources', 'other.list'] as const) {
      assert.equal(readFileSync(join(dir, name), 'utf8'), files[name]);
    }
    // Nothing left to disable: no output, no change.
    assert.equal(repair(), '');
  } finally {
    rmSync(apt, { recursive: true, force: true });
  }
});

test('a runner with an empty Ubuntu apt source gets it back, and a configured source is left alone', () => {
  const apt = mkdtempSync(join(tmpdir(), 'insignia-apt-'));
  try {
    const sources = join(apt, 'sources.list.d/ubuntu.sources');
    const mirrors = join(apt, 'apt-mirrors.txt');
    const release = join(apt, 'os-release');
    mkdirSync(dirname(sources));
    writeFileSync(sources, '');
    writeFileSync(mirrors, 'http://mirror.example.invalid/ubuntu\tpriority:1\n');
    writeFileSync(release, 'ID=ubuntu\nVERSION_CODENAME=resolute\n');
    const repair = () => execFileSync('bash', [join(root, 'scripts/ci/repair-apt-sources.sh'), apt, release]);
    const source = (uri: string) =>
      [
        'Types: deb',
        `URIs: ${uri}`,
        'Suites: resolute resolute-updates resolute-backports resolute-security',
        'Components: main restricted universe multiverse',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n');

    repair();
    assert.equal(readFileSync(sources, 'utf8'), source(`mirror+file:${mirrors}`));

    writeFileSync(sources, 'Types: deb\n');
    repair();
    assert.equal(readFileSync(sources, 'utf8'), 'Types: deb\n');

    rmSync(sources);
    rmSync(mirrors);
    repair();
    assert.equal(readFileSync(sources, 'utf8'), source('http://archive.ubuntu.com/ubuntu'));
  } finally {
    rmSync(apt, { recursive: true, force: true });
  }
});
