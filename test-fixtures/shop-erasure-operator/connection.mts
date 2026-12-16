import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const owner = 'insignia_local';
const port = 5432;
const urlShape = /^postgresql:\/\/(?:insignia_local:([0-9a-f]{64})@localhost)?\/([a-z0-9_]+)\?host=([^&#?\s]+)$/;
const socketShape = /^\/(?:[a-zA-Z0-9_.-]+\/)*insignia-isolated-pg-[a-zA-Z0-9]+\/socket$/;
const passwordShape = /^[0-9a-f]{64}$/;

function refuse(): never {
  throw new Error('Exactly one private owned shop-erasure fixture socket is required');
}

/** Match the launcher's owner URI or backup.mts's authority-less local recovery URI. */
export async function fixtureConnection(
  address: string | undefined,
  purpose: 'source' | 'recovery',
  env: NodeJS.ProcessEnv = process.env,
) {
  const match = address?.match(urlShape);
  if (!match || match[0] !== address) refuse();
  const [, urlPassword, database, encodedHost] = match;
  if (!database || !encodedHost) refuse();
  if (purpose === 'source' ? database !== owner || !urlPassword : !/^insignia_recovery_[a-z0-9_]{1,40}$/.test(database))
    refuse();

  // The backup tool passes the isolated login separately to its import process.
  const password = urlPassword ?? (env.PGUSER === owner ? env.PGPASSWORD : undefined);
  if (password?.length !== 64 || !passwordShape.test(password)) refuse();
  let host: string;
  try {
    host = decodeURIComponent(encodedHost);
  } catch {
    refuse();
  }
  if (host.match(socketShape)?.[0] !== host) refuse();
  if (
    ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'].some((key) => env[key] !== undefined) ||
    Object.entries({ PGHOST: host, PGPORT: String(port), PGUSER: owner, PGDATABASE: database }).some(
      ([key, expected]) => env[key] !== undefined && env[key] !== expected,
    )
  )
    refuse();

  try {
    for (const path of [dirname(host), host]) {
      const info = await lstat(path);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        info.mode & 0o077 ||
        (await realpath(path)) !== path
      )
        refuse();
    }
    const socket = await lstat(join(host, `.s.PGSQL.${port}`));
    if (!socket.isSocket() || socket.uid !== process.getuid?.()) refuse();
  } catch {
    refuse();
  }
  return { host, port, user: owner, password, database, ssl: false };
}

export function fixtureOwnerConnection(address: string | undefined) {
  return fixtureConnection(address, 'source');
}

// The fixture dump wrapper uses libpq. Check its environment before psql or pg_dump runs.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { PGHOST, PGDATABASE, PGUSER, PGPASSWORD } = process.env;
    if (PGUSER !== owner || PGDATABASE !== owner || !PGHOST || !PGPASSWORD || !passwordShape.test(PGPASSWORD)) refuse();
    await fixtureOwnerConnection(
      `postgresql://${owner}:${PGPASSWORD}@localhost/${owner}?host=${encodeURIComponent(PGHOST)}`,
    );
  } catch {
    console.error('Owned fixture database endpoint required');
    process.exitCode = 1;
  }
}
