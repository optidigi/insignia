import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { packageOperations } from './package-operations.mts';
import { jsonRecord, object, requiredEnv } from './validation.mts';

const identity = { sourceHead: '1'.repeat(40), sourceTree: '2'.repeat(40) };
async function fixture(parent: string) {
  const worker = join(parent, 'worker');
  await mkdir(join(worker, 'dist'), { recursive: true });
  await mkdir(join(worker, 'node_modules/pg'), { recursive: true });
  await writeFile(join(worker, 'package.json'), JSON.stringify({ name: '@insignia/worker', type: 'module' }));
  await writeFile(join(worker, 'dist/main.js'), 'export {};\n');
  await writeFile(
    join(worker, 'dist/queue-contract.js'),
    "export const QUEUE_SCHEMA_VERSION=49, WEBHOOK_QUEUE='insignia.shopify-webhook.v1';\n",
  );
  await writeFile(join(worker, 'node_modules/pg/package.json'), JSON.stringify({ name: 'pg', main: 'index.cjs' }));
  await writeFile(
    join(worker, 'node_modules/pg/index.cjs'),
    'exports.Pool=class { async connect(){throw Error("test-only unavailable DB")} async end(){} };\n',
  );
  return worker;
}
async function verifyClosure(artifact: string) {
  const result = spawnSync(
    join(artifact, 'bin/node'),
    [
      '--input-type=module',
      '-e',
      `
import {createRequire} from 'node:module';
const {Pool}=createRequire(new URL('./apps/worker/package.json',import.meta.url))('pg');
if(typeof Pool!=='function')throw Error('closure missing');
await import('./scripts/operations/heartbeat.mts');
await import('./scripts/operations/heartbeat-snapshot.mts');
await import('./scripts/operations/backup-expiry.mts');
await import('./scripts/privacy/restore-exclusions.mts');
`,
    ],
    { cwd: artifact, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
}
async function verifyCollector(artifact: string, scratch: string) {
  const config = join(scratch, 'config.json');
  const startup = join(scratch, 'startup.json');
  const output = join(scratch, 'aggregates');
  await mkdir(output, { mode: 0o700 });
  await writeFile(
    startup,
    JSON.stringify({ databaseUrl: 'postgresql://testmonitor:test-only-password@127.0.0.1:1/absent' }),
    { mode: 0o600 },
  );
  await writeFile(
    config,
    JSON.stringify({
      outputDirectory: output,
      databaseStartupFile: startup,
      backupSource: { kind: 'external-marker', markerFile: join(scratch, 'missing-marker') },
      stalledAfterSeconds: 900,
    }),
    { mode: 0o600 },
  );
  const result = spawnSync(join(artifact, 'bin/node'), [join(artifact, 'scripts/operations/heartbeat-snapshot.mts')], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin', INSIGNIA_HEARTBEAT_SNAPSHOT_CONFIG: config },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'heartbeat_snapshot_incomplete\n');
  assert.equal(jsonRecord(await readFile(join(output, 'processing.json'), 'utf8')).stalledCount, null);
}

async function verifyMigrator(artifact: string, manifest: Record<string, unknown>) {
  const repository = join(import.meta.dirname, '../..');
  const migrations = (await readdir(join(repository, 'packages/database/migrations'))).filter((name) =>
    name.endsWith('.sql'),
  );
  assert.ok(migrations.length > 1);
  assert.deepEqual(
    Object.keys(object(manifest.files))
      .filter((key) => key.startsWith('packages/database/migrations/'))
      .sort(),
    migrations.sort().map((name) => `packages/database/migrations/${name}`),
  );
  const pin = object(jsonRecord(await readFile(join(repository, 'package.json'), 'utf8')).devDependencies).dbmate;
  const version = spawnSync(join(artifact, 'bin/dbmate'), ['--version'], { cwd: '/', encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `dbmate version ${pin}`);
  const [first, second] = migrations.sort();
  const guarded = spawnSync(
    join(artifact, 'bin/node'),
    [join(artifact, 'scripts/operations/guarded-migration.mts'), '1', first?.slice(0, 14) ?? '', '--dry-run'],
    { cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.ok(guarded.stdout.includes(`-- ${second}\n`));
  assert.ok(guarded.stdout.includes('\nROLLBACK;\n'));
}

test('operations package relocates with its complete module paths, executable Node and digest inventory', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'insignia-operations-'));
  try {
    const worker = await fixture(scratch);
    const receipt = await packageOperations({
      workerPackage: worker,
      destination: join(scratch, 'package'),
      ...identity,
    });
    const artifact = join(scratch, 'relocated');
    await rename(join(scratch, 'package'), artifact);
    await rm(worker, { recursive: true, force: true });
    await verifyClosure(artifact);
    await verifyCollector(artifact, scratch);
    const raw = await readFile(join(artifact, 'manifest.json'));
    assert.equal(createHash('sha256').update(raw).digest('hex'), receipt.manifestSha256);
    const manifest = jsonRecord(raw.toString('utf8'));
    assert.equal(manifest.sourceTree, identity.sourceTree);
    assert.equal(manifest.sourceHead, identity.sourceHead);
    const notices: unknown = JSON.parse(await readFile(join(artifact, 'THIRD-PARTY-NOTICES.json'), 'utf8'));
    assert(Array.isArray(notices));
    assert.deepEqual(
      notices.map((value) => object(value).name),
      ['dbmate'],
    );
    const goModules = [
      ...(await readFile(join(artifact, 'bin/dbmate'), 'latin1')).matchAll(/\ndep\t(\S+)\t(\S+)\th1:/g),
    ].map((match) => `${match[1]}@${match[2]}`);
    assert(goModules.some((module) => module.startsWith('github.com/lib/pq@')));
    const dbmateFiles = object(notices[0]).licenseFiles;
    assert(Array.isArray(dbmateFiles) && dbmateFiles.length === 3);
    for (const file of dbmateFiles) {
      assert((await readFile(join(artifact, String(file)), 'utf8')).length > 0);
      assert(object(manifest.files)[String(file)], 'third-party notices must be byte-bound by the artifact');
    }
    assert.match(String(dbmateFiles[2]), /GLIBC-LGPL\.txt$/);
    assert.match(
      await readFile(join(artifact, String(dbmateFiles[2])), 'utf8'),
      /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/,
    );
    const goNotices = await readFile(join(artifact, String(dbmateFiles[1])), 'utf8');
    assert.deepEqual(
      goModules.filter((module) => !goNotices.includes(`\n${module} `)),
      [],
      'regenerate with node scripts/ci/dbmate-notices.mts',
    );
    for (const key of [
      'bin/node',
      'NODE-LICENSE',
      'scripts/operations/backup-expiry.mts',
      'scripts/privacy/restore-exclusions.mts',
      'scripts/privacy/restore-webhook-queue.mts',
      'packages/database/migrations/20261018000500_restore_validation_namespace.sql',
      'apps/worker/node_modules/pg/index.cjs',
      'bin/dbmate',
      'scripts/operations/guarded-migration.mts',
    ]) {
      assert.equal(
        object(object(manifest.files)[key]).sha256,
        createHash('sha256')
          .update(await readFile(join(artifact, key)))
          .digest('hex'),
      );
    }
    await verifyMigrator(artifact, manifest);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('operations packaging rejects private worker input and escaping dependency links', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'insignia-operations-invalid-'));
  try {
    const worker = await fixture(scratch);
    await writeFile(join(worker, 'dist/credentials.json'), 'test-only private fixture');
    await assert.rejects(
      packageOperations({ workerPackage: worker, destination: join(scratch, 'private'), ...identity }),
      /Private file/,
    );
    await rm(join(worker, 'dist/credentials.json'));
    await symlink('/etc/passwd', join(worker, 'node_modules/escape'));
    await assert.rejects(
      packageOperations({ workerPackage: worker, destination: join(scratch, 'escape'), ...identity }),
      /escaped/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('actual portable worker operations dependencies and collector work after relocation without checkout', {
  skip: !process.env.M5_WORKER_PACKAGE_ENTRY && 'Current portable worker is supplied by runtime CI',
}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'insignia-operations-real-'));
  try {
    const artifact = join(scratch, 'artifact');
    await packageOperations({
      workerPackage: join(requiredEnv('M5_WORKER_PACKAGE_ENTRY'), '../..'),
      destination: artifact,
      ...identity,
    });
    await verifyClosure(artifact);
    await verifyCollector(artifact, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
