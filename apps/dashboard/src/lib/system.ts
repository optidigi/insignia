import { COPY_REPORT } from '@insignia/observability/error-words';
import type { SystemOverview } from '../data/types.ts';
import { count, duration } from './format.ts';
import { report } from './report.ts';

const MINUTE = 60_000;
/** It runs once a day. */
const BACKUP_MAX_AGE = 26 * 60 * MINUTE;
export type Check = {
  name: string;
  /** `none`: there is nothing to check. `unknown`: the monitor on the server didn't tell. */
  state: 'good' | 'wait' | 'bad' | 'none' | 'unknown';
  says: string;
  todo?: string;
  /** Also in the list of problems, so it isn't counted twice. */
  listed?: true;
};

export function systemChecks(system: SystemOverview, now: Date): Check[] {
  const age = (time: string | null) => (time ? now.getTime() - Date.parse(time) : 0);
  const { workerSeenAt, shopify, waiting, monitor, schema } = system;
  const checks: Check[] = [{ name: 'Database', state: 'good', says: 'Works' }];

  const work = 'Background work';
  if (!workerSeenAt) checks.push({ name: work, state: 'none', says: 'No stores yet' });
  else if (age(workerSeenAt) > 15 * MINUTE)
    checks.push({
      name: work,
      state: 'bad',
      says: `Stopped ${duration(age(workerSeenAt))} ago`,
      todo: `New orders wait. ${COPY_REPORT}`,
    });
  else checks.push({ name: work, state: 'good', says: `Last active ${duration(age(workerSeenAt))} ago` });

  if (!shopify.unreachable) checks.push({ name: 'Shopify', state: 'good', says: 'Works' });
  else {
    const long = age(shopify.since) > 60 * MINUTE;
    checks.push({
      name: 'Shopify',
      state: long ? 'bad' : 'wait',
      says: `Can’t reach ${shopify.unreachable} of ${count(shopify.stores, 'store')}, for ${duration(age(shopify.since))}`,
      todo: long
        ? `Check shopifystatus.com. If Shopify works: ${COPY_REPORT}`
        : 'Insignia tries again every 5 minutes.',
      listed: true,
    });
  }

  const late = age(waiting.oldestAt) > 15 * MINUTE;
  checks.push({
    name: 'Messages from Shopify',
    state: late ? 'bad' : 'good',
    says: waiting.count
      ? `${waiting.count} waiting, the oldest for ${duration(age(waiting.oldestAt))}`
      : 'All processed',
    ...(late && { todo: `New orders come in later. ${COPY_REPORT}` }),
  });
  const old = !monitor?.backupAt || age(monitor.backupAt) > BACKUP_MAX_AGE;
  checks.push(
    monitor
      ? {
          name: 'Backup',
          state: old ? 'bad' : 'good',
          says: monitor.backupAt ? `Last good backup ${duration(age(monitor.backupAt))} ago` : 'No good backup found',
          ...(old && { todo: COPY_REPORT }),
        }
      : { name: 'Backup', state: 'unknown', says: 'The server doesn’t answer' },
  );
  const overdue = monitor?.overdue ?? null;
  checks.push(
    overdue === null
      ? { name: 'Deleting old data', state: 'unknown', says: 'Not checked in the last hour' }
      : {
          name: 'Deleting old data',
          state: overdue ? 'bad' : 'good',
          says: overdue ? `${count(overdue, 'item')} too late` : 'On time',
          ...(overdue && { todo: COPY_REPORT }),
        },
  );
  checks.push(
    schema.pending
      ? {
          name: 'Database version',
          state: 'wait',
          says: `${count(schema.pending, 'update')} to go`,
          todo: `Normal during an update. Still there after an hour? ${COPY_REPORT}`,
        }
      : { name: 'Database version', state: 'good', says: `Up to date (${schema.version})` },
  );
  return checks;
}
export const unreadChecks = (system: SystemOverview, now: Date) =>
  systemChecks(system, now).flatMap(({ state, name }) => (state === 'unknown' ? name : []));
/** What isn't also a problem in the list. */
export const systemProblems = (system: SystemOverview, now: Date) =>
  systemChecks(system, now).filter(({ state, listed }) => state === 'bad' && !listed);
export const checkReport = ({ name, says }: Check, system: SystemOverview, now: Date) =>
  report(name, {
    'What the dashboard says': says,
    Seen: now.toISOString(),
    'Database version': system.schema.version,
    'Version of the dashboard': system.commit,
  });
