import { readdir } from 'node:fs/promises';
import type { Observability } from '@insignia/observability';

/** build-worker.sh copies packages/database/migrations next to dist. */
const BUNDLED_MIGRATIONS = new URL('../migrations/', import.meta.url);

/** Without a bundle (a source checkout) there is nothing to compare. */
export function createSchemaLedgerCheck(input: {
  directory?: string | URL;
  database: { query(sql: string): Promise<{ rows: { version: string }[] }> };
  logger: Pick<Observability['logger'], 'warn'>;
}) {
  let bundled: Promise<string[] | undefined> | undefined;
  let reported: string | undefined;
  return async (): Promise<void> => {
    try {
      bundled ??= readdir(input.directory ?? BUNDLED_MIGRATIONS).then(
        (names) =>
          names
            .filter((name) => /^[0-9]+_.*\.sql$/.test(name))
            .map((name) => name.slice(0, name.indexOf('_')))
            .sort(),
        () => undefined,
      );
      const expected = await bundled;
      if (!expected) return;
      let applied: Set<string>;
      try {
        const { rows } = await input.database.query('SELECT version FROM public.schema_migrations');
        applied = new Set(rows.map((row) => row.version));
      } catch {
        if (reported !== 'unavailable') input.logger.warn('schema_ledger_unavailable');
        reported = 'unavailable';
        return;
      }
      const missingVersions = expected.filter((version) => !applied.has(version));
      const unexpectedVersions = [...applied].filter((version) => !expected.includes(version)).sort();
      const state = JSON.stringify([missingVersions, unexpectedVersions]);
      if (state !== reported && (missingVersions.length || unexpectedVersions.length))
        input.logger.warn('schema_ledger_drift', { schemaLedger: { missingVersions, unexpectedVersions } });
      reported = state;
    } catch {
      reported = undefined;
    }
  };
}
