/**
 * Prints the SQL that applies the next migration after an expected ledger, for psql running as the schema
 * owner inside the database container (deployment/m5-runtime/README.md, "Apply a migration through the
 * guarded schema owner"). It does what `dbmate up` does for one file, the `-- migrate:up` block and its
 * schema_migrations row in one transaction, under a 5 s lock_timeout, and refuses unless the ledger is
 * exactly the expected prefix of the migrations shipped next to this script, before and after.
 *
 * Usage: guarded-migration.mts <ledger rows before> <last version before> [--dry-run] [--allow-manual]
 * The operations image ships this script, the migrations and the pinned dbmate.
 *
 * A migration whose letters, with everything else removed, contain "manualapply" (the `insignia:manual-apply` marker in
 * any spelling, with or without "insignia") is refused, like
 * `transaction:false`, so the automatic staging deploy stops before the new images start. An operator applies it
 * by hand with --allow-manual; the automatic deploy never passes that option.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Migration = { version: string; file: string; source: string };

export function readMigrations(directory: string): Migration[] {
  return readdirSync(directory)
    .filter((file) => /^\d{14}_[\w-]+\.sql$/.test(file))
    .sort()
    .map((file) => ({ version: file.slice(0, 14), file, source: readFileSync(join(directory, file), 'utf8') }));
}

// Keeps a migration out of automatic deploys. Fails closed: only the letters are compared, case-folded after NFKC,
// so any spelling of "manual apply" anywhere in the file refuses it. infra's bin/insignia-migrate folds the same way.
export const marksManualApply = (source: string) =>
  source
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}]/gu, '')
    .includes('manualapply');

const ledgerIs = (versions: string[]) =>
  `(SELECT coalesce(array_agg(version::text ORDER BY version), '{}') FROM public.schema_migrations) IS DISTINCT FROM ARRAY[${versions.map((version) => `'${version}'`).join(',')}]::text[]`;

export function guardedMigrationSql(
  migrations: Migration[],
  {
    rows,
    last,
    dryRun = false,
    allowManual = false,
  }: { rows: string; last: string; dryRun?: boolean; allowManual?: boolean },
): { version: string; file: string; sql: string } {
  if (!/^\d+$/.test(rows)) throw new Error('Ledger rows must be a whole number');
  if (!/^\d{14}$/.test(last)) throw new Error('The last version must be 14 digits');
  const at = migrations.findIndex((migration) => migration.version === last);
  if (at < 0) throw new Error(`${last} is not a migration in this image`);
  if (Number(rows) !== at + 1)
    throw new Error(`A ledger of ${rows} rows cannot end at ${last}: it is migration ${at + 1} in this image`);
  const next = migrations[at + 1];
  if (!next) throw new Error(`A ledger ending at ${last} already holds every migration in this image`);
  if (next.source.includes('transaction:false')) throw new Error(`${next.file} uses transaction:false: not supported`);
  if (!allowManual && marksManualApply(next.source))
    throw new Error(`${next.file} is marked insignia:manual-apply: apply it by hand with --allow-manual`);
  // dbmate's own markers: `--` then optional spaces, `migrate:up` / `migrate:down`, options to the line end.
  const up = next.source.match(/^--\s*migrate:up[^\n]*\n([\s\S]*?)(?=^--\s*migrate:down|(?![\s\S]))/m);
  if (!up) throw new Error(`${next.file} has no -- migrate:up block`);
  const before = migrations.slice(0, at + 1).map(({ version }) => version);
  const sql = [
    '\\set ON_ERROR_STOP 1',
    'BEGIN;',
    "SET LOCAL lock_timeout = '5s';",
    `DO $guard$ BEGIN IF ${ledgerIs(before)} THEN RAISE EXCEPTION 'ledger guard'; END IF; END $guard$;`,
    `-- ${next.file}`,
    (up[1] ?? '').trimEnd(),
    `INSERT INTO public.schema_migrations(version) VALUES ('${next.version}');`,
    `DO $guard$ BEGIN IF ${ledgerIs([...before, next.version])} THEN RAISE EXCEPTION 'ledger post-guard'; END IF; END $guard$;`,
    dryRun ? 'ROLLBACK;' : 'COMMIT;',
    'SELECT count(*), max(version) FROM public.schema_migrations;',
    '',
  ].join('\n');
  return { version: next.version, file: next.file, sql };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = new Set(['--dry-run', '--allow-manual']);
  const args = process.argv.slice(2);
  const [rows, last, ...rest] = args;
  if (!rows || !last || rows.startsWith('-') || last.startsWith('-') || !rest.every((arg) => options.has(arg))) {
    console.error(
      'Usage: guarded-migration.mts <ledger rows before> <last version before> [--dry-run] [--allow-manual]',
    );
    process.exit(2);
  }
  const dryRun = rest.includes('--dry-run');
  const allowManual = rest.includes('--allow-manual');
  try {
    const directory = fileURLToPath(new URL('../../packages/database/migrations/', import.meta.url));
    const { file, sql } = guardedMigrationSql(readMigrations(directory), { rows, last, dryRun, allowManual });
    process.stdout.write(sql);
    console.error(`${dryRun ? 'SQL for a dry run of' : 'SQL to apply'} ${file} after ${rows} rows ending at ${last}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
