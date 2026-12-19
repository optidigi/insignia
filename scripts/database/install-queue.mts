import { createRequire } from 'node:module';
import type { PoolClient } from 'pg';

const workerRequire = createRequire(new URL('../../apps/worker/package.json', import.meta.url));
const { getConstructionPlans, getMigrationPlans, getRollbackPlans, PgBoss }: typeof import('pg-boss') = await import(
  workerRequire.resolve('pg-boss')
);
const { Pool }: typeof import('pg') = workerRequire('pg');

import {
  assertQueueContract,
  QUEUE_POLICY,
  QUEUE_SCHEMA_VERSION,
  REFRESH_QUEUE,
  WEBHOOK_QUEUE,
} from '../../apps/worker/dist/queue-contract.js';

const queues = Object.freeze([WEBHOOK_QUEUE, REFRESH_QUEUE]);

// The one reviewed schema step this release can apply and reverse
// (deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49).
const STEP = Object.freeze({ release: '12.42.1', from: 48, to: 49, indexes: ['job_common_i18'] });
/** As the guarded migrator: a lock wait longer than this fails the whole transaction, and the operator reruns it. */
const LOCK_TIMEOUT = '5s';

function reviewedSchema(schema: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid queue schema');
  const metadata = workerRequire('pg-boss/package.json');
  if (metadata.version !== STEP.release || metadata.pgboss.schema !== STEP.to || QUEUE_SCHEMA_VERSION !== STEP.to)
    throw new Error('Unreviewed pg-boss migration plan');
}

/** One owner transaction: guards, then pg-boss's own plan, then a readback, so a failure anywhere commits nothing. */
function ownerTransaction(schema: string, from: number, plan: string, readback: string) {
  // pg-boss sets a 30 s lock timeout; new jobs would queue behind it that long. Wait 5 s, then rerun.
  const timeouts = plan.match(/^\s*SET LOCAL lock_timeout = \d+;$/gm) ?? [];
  if (timeouts.length !== 1) throw new Error('Unreviewed pg-boss migration plan');
  const steps = plan.replace(/^\s*SET LOCAL lock_timeout = \d+;$/m, `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';`);
  const names = [...queues].sort().map((name) => `'${name}'`);
  return `\\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';
SELECT pg_advisory_xact_lock(hashtext('insignia.m5-024.queue-owner'));
DO $guard$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${schema}') THEN
    RAISE EXCEPTION 'Expected queue schema ${from}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${schema}'
      AND nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
    RAISE EXCEPTION 'Queue schema owner required';
  END IF;
END $guard$;
LOCK TABLE ${schema}.version IN ACCESS EXCLUSIVE MODE;
DO $guard$ BEGIN
  IF (SELECT count(*) FROM ${schema}.version) <> 1 OR (SELECT version FROM ${schema}.version) <> ${from} THEN
    RAISE EXCEPTION 'Expected queue schema ${from}';
  END IF;
  IF (SELECT array_agg(name ORDER BY name) FROM ${schema}.queue) IS DISTINCT FROM ARRAY[${names.join(', ')}]::text[]
      OR EXISTS (SELECT 1 FROM ${schema}.queue WHERE partition OR table_name <> 'job_common' OR paused_on IS NOT NULL) THEN
    RAISE EXCEPTION 'Unreviewed queue set';
  END IF;
END $guard$;
${steps.trim()}
DO $guard$ BEGIN
  IF NOT (${readback}) THEN
    RAISE EXCEPTION 'Queue schema readback failed';
  END IF;
END $guard$;
COMMIT;
SELECT version FROM ${schema}.version;
`;
}

function indexesValid(schema: string) {
  const relations = STEP.indexes.map((name) => `to_regclass('${schema}.${name}')`).join(', ');
  return `(SELECT count(*) FROM pg_index WHERE indexrelid IN (${relations}) AND indisvalid AND indisready) = ${STEP.indexes.length}`;
}

/** The owner's upgrade from schema 48 as one psql transaction. Needs no database. */
export function queueUpgradeSql(schema = 'pgboss') {
  reviewedSchema(schema);
  const [ddl, indexes, ...extra] = getMigrationPlans(schema, STEP.from)
    .trim()
    .split(/^\s*COMMIT;\s*$/m);
  const concurrentIndex = /^CREATE (UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS (\w+) /gm;
  const built = [...(indexes ?? '').matchAll(concurrentIndex)].map((match) => match[2]);
  if (!ddl?.startsWith('BEGIN;') || !indexes || extra.length || JSON.stringify(built) !== JSON.stringify(STEP.indexes))
    throw new Error('Unreviewed pg-boss migration plan');
  // The indexes are built inside the DDL transaction, without CONCURRENTLY or IF NOT EXISTS, so the
  // new version is never stamped with a missing or stale index. The build briefly blocks new jobs.
  const steps = `${ddl.slice('BEGIN;'.length).trim()}\n${indexes.replace(concurrentIndex, 'CREATE $1INDEX $2 ').trim()}`;
  return ownerTransaction(
    schema,
    STEP.from,
    steps,
    `(SELECT version FROM ${schema}.version) = ${STEP.to} AND ${indexesValid(schema)}`,
  );
}

/** pg-boss's own reverse of the upgrade, back to schema 48, as one psql transaction. Needs no database. */
export function queueRollbackSql(schema = 'pgboss') {
  reviewedSchema(schema);
  const plan = getRollbackPlans(schema, STEP.to).trim();
  const steps = plan.replace(/^BEGIN;/, '').replace(/^\s*COMMIT;$/m, '');
  if (!plan.startsWith('BEGIN;') || !plan.endsWith('COMMIT;') || /^\s*(BEGIN|COMMIT);/m.test(steps))
    throw new Error('Unreviewed pg-boss rollback plan');
  const absent = STEP.indexes.map((name) => `to_regclass('${schema}.${name}') IS NULL`).join(' AND ');
  return ownerTransaction(
    schema,
    STEP.to,
    steps,
    `(SELECT version FROM ${schema}.version) = ${STEP.from} AND ${absent}`,
  );
}

async function ownerStep(client: PoolClient, schema: string, sql: string) {
  try {
    // psql reads the meta-command; the server would reject it.
    await client.query(sql.replace(/^\\set .*\n/, ''));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  const boss = new PgBoss({
    schema,
    db: { executeSql: (text, values) => client.query(text, values) },
    migrate: false,
    createSchema: false,
  });
  const current = await boss.getQueues();
  if (current.length !== queues.length) throw new Error('Unreviewed queue set');
  for (const name of queues)
    assertQueueContract(
      name,
      current.find((queue) => queue.name === name),
    );
}

// Separate owner operation. Never imported by web or worker startup.
export async function installQueue(
  connectionString: string,
  schema = 'pgboss',
  mode: 'install' | 'upgrade-from-48' | 'rollback-to-48' = 'install',
) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid queue schema');
  const pool = new Pool({ connectionString });
  let client: PoolClient | undefined;
  const boss = new PgBoss({
    connectionString,
    schema,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', () => {});
  try {
    client = await pool.connect();
    // Keep the deployed advisory-lock identity shared with existing owner operations.
    await client.query("select pg_advisory_lock(hashtext('insignia.m5-024.queue-owner'))");
    if (mode !== 'install') {
      const upgrade = mode === 'upgrade-from-48';
      await ownerStep(client, schema, upgrade ? queueUpgradeSql(schema) : queueRollbackSql(schema));
      return { schema, version: upgrade ? STEP.to : STEP.from, queues, destructiveDown: false };
    }
    const exists = await client.query('select oid from pg_namespace where nspname=$1', [schema]);
    if (exists.rowCount === 0) await client.query(getConstructionPlans(schema));
    const version = await client.query<{ version: unknown }>(`select version from ${schema}.version`);
    if (version.rowCount !== 1 || version.rows[0]?.version !== QUEUE_SCHEMA_VERSION)
      throw new Error('Unreviewed queue schema upgrade required');
    await boss.start();
    for (const name of queues) {
      if (!(await boss.getQueue(name))) await boss.createQueue(name, QUEUE_POLICY);
      assertQueueContract(name, await boss.getQueue(name));
    }
    return { schema, version: QUEUE_SCHEMA_VERSION, queues, destructiveDown: false };
  } finally {
    try {
      await boss.stop({ graceful: true });
    } finally {
      try {
        if (client) await client.query("select pg_advisory_unlock(hashtext('insignia.m5-024.queue-owner'))");
      } finally {
        client?.release();
        await pool.end();
      }
    }
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2);
  const modes = ['--upgrade-from-48', '--print-upgrade-from-48', '--print-rollback-to-48'];
  if (args.length > 1 || (args.length && !modes.includes(args[0] ?? '')))
    throw new Error(`Usage: node scripts/database/install-queue.mts [${modes.join(' | ')}]`);
  // The print modes only print. The schema owner runs the SQL with psql (deployment/m5-runtime/README.md).
  if (args[0] === '--print-upgrade-from-48') process.stdout.write(queueUpgradeSql());
  else if (args[0] === '--print-rollback-to-48') process.stdout.write(queueRollbackSql());
  else {
    if (process.env.INSIGNIA_QUEUE_OWNER_INSTALL !== 'explicit-reviewed-owner-operation')
      throw new Error('Queue installation requires explicit owner operation');
    if (!process.env.DATABASE_URL) throw new Error('Missing owner database endpoint');
    console.log(
      JSON.stringify(
        await installQueue(process.env.DATABASE_URL, 'pgboss', args.length ? 'upgrade-from-48' : 'install'),
      ),
    );
  }
}
