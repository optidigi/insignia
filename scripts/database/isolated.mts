/** Owned PostgreSQL18 fixture. Never reads an ambient database endpoint. */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const passwordAuth = process.argv[2] === '--password-auth';
const args = process.argv.slice(passwordAuth ? 3 : 2);
if (args[0] === '--help') {
  console.log(
    'node scripts/database/isolated.mts [--password-auth] [-- command args...]\nRequires PostgreSQL18 initdb, pg_ctl and createdb on PATH or INSIGNIA_PG_BIN. Default: corepack pnpm check:database.',
  );
} else {
  if (args.length && args[0] !== '--') throw new Error('Use -- before the fixture command');
  const command = args.length ? args.slice(1) : ['corepack', 'pnpm', 'check:database'];
  const executable = command[0];
  if (!executable) throw new Error('Missing fixture command');
  // Child test runners may change working directory before starting restore tools.
  const pgBin = process.env.INSIGNIA_PG_BIN ? resolve(process.env.INSIGNIA_PG_BIN) : undefined;
  const binary = (name: string) => (pgBin ? join(pgBin, name) : name);
  let interrupted = false;
  let fixtureCommand: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
    try {
      return process.kill(-pid, signal);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
      throw error;
    }
  }
  async function stopFixtureGroup(pid: number) {
    if (!signalGroup(pid, 'SIGTERM')) return;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (!signalGroup(pid, 0)) return;
      await delay(50);
    }
    signalGroup(pid, 'SIGKILL');
  }
  function interrupt() {
    interrupted = true;
    if (fixtureCommand?.pid) stopping ??= stopFixtureGroup(fixtureCommand.pid);
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const root = await mkdtemp(join(tmpdir(), 'insignia-isolated-pg-'));
  const socket = join(root, 'socket');
  const data = join(root, 'data');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // The default suite also has separately admitted role/restore targets. Never
  // inherit those targets or opt-ins into an owned-cluster invocation. A custom
  // command can explicitly configure its own extra test environment if intended.
  const auxiliarySelectors = new Set([
    'DATABASE_URL',
    'WEB_RUNTIME_GRANTS_TEST_URL',
    'PRIVACY_RESTORE_TEST_URL',
    'M5_SCHEMA_TEST_URL',
    'M6_RUNTIME_GRANTS',
    'M6_INSPECTION_INTEGRATION',
    'CREDENTIAL_RECONNECT_TEST',
    'M4_PERSISTED_VECTOR_OUTPUT',
    'M5_RECOVERY_EXAMPLE_PATH',
    'M5_BOOTSTRAP_STRESS_SESSIONS',
    'SHOP_ERASURE_REHEARSAL',
    'SHOP_ERASURE_RESTORE_REHEARSAL',
    'INSIGNIA_SHOP_RESTORE_SCRATCH',
  ]);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('PG') && !auxiliarySelectors.has(key)),
  );
  if (pgBin) env.INSIGNIA_PG_BIN = pgBin;
  Object.assign(env, { PGHOST: socket, PGPORT: '5432', PGUSER: 'insignia_local', PGDATABASE: 'insignia_local' });
  async function run(file: string, argv: string[], capture = false): Promise<string> {
    return new Promise((accept, reject) => {
      let output = '';
      const child = spawn(file, argv, { env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.once('error', reject);
      child.once('exit', (code, signal) =>
        code === 0 ? accept(output) : reject(new Error(`${file} failed (${signal ?? code})`)),
      );
    });
  }
  async function cleanup() {
    try {
      if (existsSync(join(data, 'postmaster.pid')))
        await run(binary('pg_ctl'), ['-D', data, '-m', 'fast', '-w', '-t', '30', 'stop']);
    } catch (error) {
      console.error(`Fixture shutdown failed; retained ${root}`);
      throw error;
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
    await rm(root, { recursive: true, force: true });
  }
  try {
    const version = await run(binary('initdb'), ['--version'], true);
    if (!/\(PostgreSQL\) 18\./.test(version)) throw new Error('PostgreSQL18 tools required');
    await mkdir(socket, { mode: 0o700 });
    const init = [
      '-D',
      data,
      '-A',
      passwordAuth ? 'scram-sha-256' : 'trust',
      '-U',
      'insignia_local',
      '--no-locale',
      '-E',
      'UTF8',
    ];
    const passwordFile = join(root, 'owner-password');
    const password = passwordAuth ? randomBytes(32).toString('hex') : undefined;
    if (password) {
      await writeFile(passwordFile, `${password}\n`, { mode: 0o600, flag: 'wx' });
      init.push('--pwfile', passwordFile);
      env.PGPASSWORD = password;
    }
    if (process.env.INSIGNIA_PG_SHARE) init.push('-L', resolve(process.env.INSIGNIA_PG_SHARE));
    await run(binary('initdb'), init);
    if (password) await rm(passwordFile);
    await run(binary('pg_ctl'), [
      '-D',
      data,
      '-l',
      join(root, 'postgres.log'),
      '-o',
      `-k ${quote(socket)} -h '' -p 5432 -F`, // -F: no fsync, the cluster is thrown away
      '-w',
      'start',
    ]);
    await run(binary('createdb'), ['insignia_local']);
    if (interrupted) throw new Error('Fixture interrupted before command');
    const address = new URL('postgresql://insignia_local@localhost/insignia_local');
    if (password) address.password = password;
    address.searchParams.set('host', socket);
    env.DATABASE_URL = address.href;
    console.log('Owned PostgreSQL18 fixture ready; private Unix socket, TCP disabled.');
    await new Promise<void>((accept, reject) => {
      const child = spawn(executable, command.slice(1), { env, stdio: 'inherit', detached: true });
      fixtureCommand = child;
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        fixtureCommand = undefined;
        if (code === 0 && !interrupted) accept();
        else {
          if (child.pid) stopping ??= stopFixtureGroup(child.pid);
          reject(new Error(`Fixture command failed (${signal ?? code})`));
        }
      });
    });
  } finally {
    try {
      await stopping;
    } finally {
      await cleanup();
    }
  }
}
