import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, type QueryResultRow } from 'pg';

type ApprovalLimits = { lock_ms: number; statement_ms: number; transaction_ms: number };
type Result = { kind: 'GENERATION_ERASURE_STAGED'; approvalId: string; decidedAt: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function fixtureOwnerConnection(address: string) {
  const url = new URL(address);
  const socket = url.searchParams.get('host') ?? '';
  if (
    url.protocol !== 'postgresql:' ||
    url.username !== 'insignia_local' ||
    !/^[0-9a-f]{64}$/.test(url.password) ||
    url.hostname !== 'localhost' ||
    url.port ||
    url.pathname !== '/insignia_local' ||
    url.hash ||
    url.searchParams.size !== 1 ||
    !isAbsolute(socket) ||
    basename(socket) !== 'socket' ||
    !basename(dirname(socket)).startsWith('insignia-isolated-pg-')
  ) {
    throw new Error('Owned shop-erasure rehearsal socket required');
  }
  for (const path of [dirname(socket), socket]) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      (await realpath(path)) !== path
    ) {
      throw new Error('Private shop-erasure rehearsal socket required');
    }
  }
  return {
    host: socket,
    password: url.password,
    port: 5432,
    user: 'insignia_local',
    database: 'insignia_local',
    ssl: false,
  };
}

/** One CLI invocation by the detached fixture owner. The named login has no
 * access to this connection or to the admission SQL function. */
export async function runShopErasureRehearsal(address: string, approval: string) {
  if (!uuid.test(approval)) throw new Error('Approval UUID required');
  const approvalId = approval.toLowerCase();
  const credentials = await fixtureOwnerConnection(address);

  async function oneStatement<T extends QueryResultRow>(limits: ApprovalLimits, statement: string) {
    const client = new Client({
      ...credentials,
      connectionTimeoutMillis: 5000,
      application_name: 'insignia_fixture_erasure_owner',
      options: `-c default_transaction_isolation=read\\ committed -c lock_timeout=${limits.lock_ms}ms -c statement_timeout=${limits.statement_ms}ms -c transaction_timeout=${limits.transaction_ms}ms`,
    });
    try {
      await client.connect();
      return (await client.query<T>(statement, [approvalId])).rows[0];
    } finally {
      await client.end();
    }
  }

  const limits = await oneStatement<ApprovalLimits>(
    { lock_ms: 100, statement_ms: 3000, transaction_ms: 5000 },
    'SELECT lock_ms,statement_ms,transaction_ms FROM shop_erasure_operator.approvals WHERE approval_id=$1',
  );
  if (!limits) throw new Error('Shop-erasure approval required');
  // No BEGIN, caller-supplied SQL, or follow-up COMMIT. PostgreSQL owns the
  // implicit transaction and pg resolves this query on ReadyForQuery.
  const row = await oneStatement<{ result: Result }>(limits, 'SELECT shop_erasure_operator.admit($1) AS result');
  const decision = row?.result;
  if (decision?.kind !== 'GENERATION_ERASURE_STAGED' || decision.approvalId !== approvalId) {
    throw new Error('Shop-erasure decision readback required');
  }
  return decision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [approval, ...extra] = process.argv.slice(2);
    const address = process.env.DATABASE_URL;
    if (!address || !approval || extra.length)
      throw new Error('Expected the isolated DATABASE_URL and one approval UUID');
    console.log(JSON.stringify(await runShopErasureRehearsal(address, approval)));
  } catch (error) {
    // Restrict output to the failure class. Connection strings and database
    // details can contain private fixture input.
    console.error(
      JSON.stringify({ kind: 'SHOP_ERASURE_REHEARSAL_REFUSED', sqlState: (error as { code?: string }).code }),
    );
    process.exitCode = 1;
  }
}
