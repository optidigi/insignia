import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SystemOverview } from '../data/types.ts';

const HOUR = 60 * 60_000;
/** The files that scripts/operations/heartbeat-snapshot.mts writes, for the same counts as in the alert mails. */
export async function readMonitor(directory: string | null, now: Date): Promise<SystemOverview['monitor']> {
  if (!directory) return null;
  const read = async (name: string, field: string, time: string) => {
    try {
      const value: unknown = JSON.parse(await readFile(join(directory, `${name}.json`), 'utf8'));
      const number = (key: string) => {
        const found = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
        return typeof found === 'number' && Number.isSafeInteger(found) && found >= 0 ? found : null;
      };
      // An old count says nothing about now.
      const at = number(time);
      return at === null || (time !== field && now.getTime() - at > HOUR) ? null : number(field);
    } catch {
      return null;
    }
  };
  const [backup, overdue] = await Promise.all([
    read('backup', 'completedAt', 'completedAt'),
    read('deletion', 'overdueCount', 'observedAt'),
  ]);
  return { backupAt: backup === null ? null : new Date(backup).toISOString(), overdue };
}
