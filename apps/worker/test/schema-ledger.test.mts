import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { createObservability } from '@insignia/observability';
import { Pool } from 'pg';
import { createSchemaLedgerCheck } from '../dist/schema-ledger.js';

function logs() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).trim().split('\n')) lines.push(JSON.parse(line));
      callback();
    },
  });
  const { logger } = createObservability({ stream });
  return { logger, lines };
}

function bundle(names: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'insignia-schema-ledger-'));
  for (const name of names) writeFileSync(join(directory, name), '-- migrate:up\n');
  return directory;
}

const ledger = (versions: string[]) => ({
  async query() {
    return { rows: versions.map((version) => ({ version })) };
  },
});

test('an applied ledger equal to the bundled migrations logs nothing', async () => {
  const directory = bundle(['20261208000100_a.sql', '20261208000200_b.sql', 'README.md']);
  try {
    const { logger, lines } = logs();
    const check = createSchemaLedgerCheck({
      directory,
      database: ledger(['20261208000200', '20261208000100']),
      logger,
    });
    await check();
    await check();
    assert.deepEqual(lines, []);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('drift logs one warning naming missing and unexpected versions, again only when it changes', async () => {
  const directory = bundle(['20261208000100_a.sql', '20261208000200_b.sql', '20261208000300_c.sql']);
  try {
    const { logger, lines } = logs();
    let applied = ['20261208000100', '20990101000000'];
    const check = createSchemaLedgerCheck({ directory, database: ledger([]), logger });
    const live = createSchemaLedgerCheck({
      directory,
      database: {
        async query() {
          return { rows: applied.map((version) => ({ version })) };
        },
      },
      logger,
    });
    await live();
    await live();
    assert.equal(lines.length, 1);
    assert.deepEqual(
      { ...lines[0], time: undefined },
      {
        level: 40,
        time: undefined,
        event: 'schema_ledger_drift',
        missingVersions: ['20261208000200', '20261208000300'],
        unexpectedVersions: ['20990101000000'],
      },
    );
    applied = ['20261208000100', '20261208000200'];
    await live();
    await live();
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[1]?.missingVersions, ['20261208000300']);
    assert.deepEqual(lines[1]?.unexpectedVersions, []);
    // Equal again, then the same drift as before: it is logged again because it reappeared.
    applied = ['20261208000100', '20261208000200', '20261208000300'];
    await live();
    applied = ['20261208000100', '20261208000200'];
    await live();
    assert.equal(lines.length, 3);
    await check();
    assert.deepEqual(lines[3]?.missingVersions, ['20261208000100', '20261208000200', '20261208000300']);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('an unreadable ledger logs once and never throws; a missing bundle disables the check', async () => {
  const directory = bundle(['20261208000100_a.sql']);
  try {
    const { logger, lines } = logs();
    const denied = createSchemaLedgerCheck({
      directory,
      database: {
        async query() {
          throw Object.assign(new Error('permission denied for table schema_migrations'), { code: '42501' });
        },
      },
      logger,
    });
    await denied();
    await denied();
    assert.deepEqual(
      lines.map(({ event, level }) => ({ event, level })),
      [{ event: 'schema_ledger_unavailable', level: 40 }],
    );
    let queried = false;
    const unbundled = createSchemaLedgerCheck({
      directory: join(directory, 'absent'),
      database: {
        async query() {
          queried = true;
          return { rows: [] };
        },
      },
      logger,
    });
    await unbundled();
    assert.equal(queried, false);
    assert.equal(lines.length, 1);
    const throwingLogger = {
      warn() {
        throw new Error('log sink failed');
      },
    };
    await createSchemaLedgerCheck({ directory, database: ledger([]), logger: throwingLogger })();
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('actual restricted worker LOGIN reads the ledger only through the reviewed grant', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  assert(process.env.DATABASE_URL);
  const migrations = new URL('../../../packages/database/migrations/', import.meta.url);
  const owner = new Pool({ connectionString: process.env.DATABASE_URL });
  const cap = `ledger_cap_${randomUUID().replaceAll('-', '')}`;
  const login = `ledger_login_${randomUUID().replaceAll('-', '')}`;
  const password = randomUUID().replaceAll('-', '');
  const grant = readFileSync(
    new URL('../../../deployment/m5-runtime/schema-ledger-grants.sql', import.meta.url),
    'utf8',
  ).replaceAll('insignia_queue_consume', cap);
  let worker: Pool | undefined;
  try {
    await owner.query(
      `CREATE ROLE ${cap} NOLOGIN; CREATE ROLE ${login} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT ${cap} TO ${login}`,
    );
    const url = new URL(process.env.DATABASE_URL);
    url.username = login;
    url.password = password;
    worker = new Pool({ connectionString: url.href });
    const { logger, lines } = logs();
    await createSchemaLedgerCheck({ directory: migrations, database: worker, logger })();
    assert.deepEqual(
      lines.map(({ event }) => event),
      ['schema_ledger_unavailable'],
    );
    await owner.query(grant);
    lines.length = 0;
    // The migrated fixture ledger equals this checkout's migrations.
    await createSchemaLedgerCheck({ directory: migrations, database: worker, logger })();
    assert.deepEqual(lines, []);
    const newest = readdirSync(migrations).sort().at(-1)?.split('_')[0];
    assert(newest);
    const ahead = bundle([...readdirSync(migrations), '20990101000000_future.sql']);
    try {
      await createSchemaLedgerCheck({ directory: ahead, database: worker, logger })();
    } finally {
      rmSync(ahead, { recursive: true });
    }
    assert.deepEqual(
      lines.map(({ event, missingVersions, unexpectedVersions }) => ({ event, missingVersions, unexpectedVersions })),
      [{ event: 'schema_ledger_drift', missingVersions: ['20990101000000'], unexpectedVersions: [] }],
    );
    // Read-only: the grant names one column, and the worker still cannot change the ledger.
    await assert.rejects(worker.query(`DELETE FROM public.schema_migrations WHERE version='${newest}'`), {
      code: '42501',
    });
    await assert.rejects(worker.query("INSERT INTO public.schema_migrations(version) VALUES ('1')"), {
      code: '42501',
    });
  } finally {
    await worker?.end();
    await owner.query(`DROP OWNED BY ${cap}; DROP ROLE ${login}; DROP ROLE ${cap}`).catch(() => {});
    await owner.end();
  }
});
