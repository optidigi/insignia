import assert from 'node:assert/strict';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { root, runOf, stepsOf, workflowSource } from './workflow-source.mts';

/** Job ids of a workflow, in order. */
function jobIds(source: string) {
  return [...source.slice(source.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z-]+):$/gm)].map((match) => match[1]);
}
function workflowSafety(source: string) {
  // Every pull request, merge group and main push runs; the route, not a path filter, skips work.
  assert.match(source, /\non:\n {2}pull_request:\n {2}merge_group:\n {2}push:\n {4}branches: \[main\]\n\n/);
  assert.doesNotMatch(source, /^ {4}paths(?:-ignore)?:/m);
  assert.doesNotMatch(source, /runs-on: (?!ubuntu-26\.04)/);
  // One build: later jobs restore it (.github/actions/restore-workspace), none rebuilds.
  const restore = readFileSync(join(root, '.github/actions/restore-workspace/action.yml'), 'utf8');
  assert.doesNotMatch(source + restore, /pnpm (?:-r )?build\b/);
  const build = stepsOf(source, 'build');
  assert.match(build.steps[0] ?? '', /uses: actions\/checkout@[a-f0-9]{40}/);
  assert.match(build.steps[0] ?? '', /fetch-depth: 0/);
  assert.match(build.steps[1] ?? '', /uses: actions\/setup-node@[a-f0-9]{40}/);
  const classifier = build.steps[2] ?? '';
  assert.match(classifier, /id: changes/);
  assert.doesNotMatch(classifier, /^ {8}if:/m);
  assert.match(classifier, /node scripts\/ci\/status-docs\.mts/);
  assert.match(classifier, /node scripts\/ci\/release-scope\.mts/);
  for (const [name, side] of [
    ['CI_BASE_SHA', 'base'],
    ['CI_HEAD_SHA', 'head'],
  ]) {
    assert.match(classifier, new RegExp(`${name}:.*github\\.event\\.pull_request\\.${side}\\.sha`));
    assert.match(classifier, new RegExp(`${name}:.*github\\.event\\.merge_group\\.${side}_sha`));
  }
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
  const source = workflowSource('ci');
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
test('CI names its PostgreSQL image once, by PG18 tag and digest, and every database job starts it', () => {
  // Renovate reads a digest-only pin as `latest`, so a digest bump once proposed PostgreSQL 19 here
  // (#763); the tag keeps engine majors manual.
  assert.match(
    readFileSync(join(root, '.github/actions/postgres/Dockerfile'), 'utf8'),
    /^FROM public\.ecr\.aws\/docker\/library\/postgres:18\.\d+-trixie@sha256:[0-9a-f]{64}$/m,
  );
  const source = workflowSource('ci');
  // A service container has no other registry to fall back to.
  assert.doesNotMatch(source, /^ +services:/m);
  for (const job of ['database', 'qualification', 'web-backend', 'packages', 'web-images'])
    assert.ok(stepsOf(source, job).block.includes('      - uses: ./.github/actions/postgres\n'), job);
  assert.match(source, /^ +POSTGRES_IMAGE: insignia-ci-postgres$/m);
  assert.match(
    readFileSync(join(root, 'scripts/worker/image-runtime.test.mts'), 'utf8'),
    /process\.env\.POSTGRES_IMAGE;/,
  );
});
test('CI runs every scripts/ci test file', () => {
  const source = workflowSource('ci');
  for (const file of readdirSync(import.meta.dirname).filter((name) => name.endsWith('.test.mts')))
    assert.ok(source.includes(` scripts/ci/${file}`), file);
});

test('CI runs the frontend gate and the browser suites with their pinned tools', () => {
  const workflow = workflowSource('ci');
  // The empty-apt-source repair (actions/runner-images#15501) must run before Playwright calls apt.
  assert.ok(
    workflow.indexOf('sudo bash scripts/ci/repair-apt-sources.sh') > 0 &&
      workflow.indexOf('sudo bash scripts/ci/repair-apt-sources.sh') <
        workflow.indexOf('exec playwright install --with-deps'),
  );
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
  assert.ok(designer.scripts.test.includes('scripts/*-check.mts'));
  assert.ok(
    readFileSync(join(root, 'frontend/designer/scripts/library-artifact-check.mts'), 'utf8').includes('dist-library'),
  );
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
test('the ci gate passes only when every job the route selected succeeded and the rest were skipped', () => {
  const command = runOf(workflowSource('ci'), 'Require every job the route selected');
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
test('every full route builds the site image and main pushes keep its archive', () => {
  const workflow = workflowSource('ci');
  const site = workflow.slice(workflow.indexOf('\n  site:'), workflow.indexOf('\n  ci:'));
  assert.match(site, /bash scripts\/ci\/docker-build\.sh --iidfile "\$out\/image\.id" apps\/site\n/);
  assert.match(site, /skopeo copy --quiet --preserve-digests "oci-archive:/);
  assert.match(
    site,
    /if: env\.KEEP_RUNTIME_ARCHIVES == 'true'\n[^\n]*upload-artifact[^\n]*\n {8}with:\n {10}name: site-image-\$\{\{ github\.run_id \}\}-/,
  );
});
