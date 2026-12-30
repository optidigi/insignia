import { COPY_REPORT } from '@insignia/observability/error-words';
import type { SystemOverview } from '../data/types.ts';
import { count, duration } from './format.ts';
import { report } from './report.ts';

const MINUTE = 60_000;
/** It runs once a day. */
const BACKUP_MAX_AGE = 26 * 60 * MINUTE;
export type Check = {
  name: string;
  state: 'good' | 'wait' | 'bad' | 'none';
  says: string;
  todo?: string;
  /** Also in the list of problems, so Home doesn't count it twice. */
  listed?: true;
};

export function systemChecks(system: SystemOverview, now: Date): Check[] {
  const age = (time: string | null) => (time ? now.getTime() - Date.parse(time) : 0);
  const { workerSeenAt, shopify, waiting, monitor, schema } = system;
  const checks: Check[] = [{ name: 'Database', state: 'good', says: 'Answers' }];

  const work = 'Work in the background';
  if (!workerSeenAt) checks.push({ name: work, state: 'none', says: 'No store to work for yet' });
  else if (age(workerSeenAt) > 15 * MINUTE)
    checks.push({
      name: work,
      state: 'bad',
      says: `Stopped ${duration(age(workerSeenAt))} ago`,
      todo: `New orders wait until it runs again. ${COPY_REPORT}`,
    });
  else checks.push({ name: work, state: 'good', says: `Last seen ${duration(age(workerSeenAt))} ago` });

  if (!shopify.unreachable) checks.push({ name: 'Shopify', state: 'good', says: 'Answers' });
  else {
    const long = age(shopify.since) > 60 * MINUTE;
    checks.push({
      name: 'Shopify',
      state: long ? 'bad' : 'wait',
      says: `No answer for ${shopify.unreachable} of ${count(shopify.stores, 'store')}, for ${duration(age(shopify.since))}`,
      todo: long
        ? `Look at shopifystatus.com. If all is well there: ${COPY_REPORT}`
        : 'We try again every 5 minutes. Nothing to do.',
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
    ...(late && { todo: `Orders appear late in Insignia. ${COPY_REPORT}` }),
  });
  if (monitor) {
    const { backupAt, overdue } = monitor;
    const old = !backupAt || age(backupAt) > BACKUP_MAX_AGE;
    checks.push({
      name: 'Backup',
      state: old ? 'bad' : 'good',
      says: backupAt ? `The last good one is from ${duration(age(backupAt))} ago` : 'No good one found',
      ...(old && { todo: COPY_REPORT }),
    });
    if (overdue === null)
      checks.push({ name: 'Deleting old data', state: 'none', says: 'Not counted in the last hour' });
    else
      checks.push({
        name: 'Deleting old data',
        state: overdue ? 'bad' : 'good',
        says: overdue ? `${count(overdue, 'piece')} past the date` : 'On time',
        ...(overdue && { todo: COPY_REPORT }),
      });
  }
  checks.push(
    schema.pending
      ? {
          name: 'Database version',
          state: 'wait',
          says: `${count(schema.pending, 'step')} behind this release`,
          todo: `Normal during a release. If it is still so in an hour: ${COPY_REPORT}`,
        }
      : { name: 'Database version', state: 'good', says: `Fits this release (${schema.version})` },
  );
  return checks;
}
/** What nobody knows now, because the monitor on the server didn't tell. */
export const unreadChecks = ({ monitor }: SystemOverview) =>
  monitor ? (monitor.overdue === null ? ['Deleting old data'] : []) : ['Backup', 'Deleting old data'];
/** What only System shows. */
export const systemProblems = (system: SystemOverview, now: Date) =>
  systemChecks(system, now).filter(({ state, listed }) => state === 'bad' && !listed);
export const checkReport = ({ name, says }: Check, system: SystemOverview, now: Date) =>
  report(name, {
    'What the dashboard says': says,
    Seen: now.toISOString(),
    'Database version': system.schema.version,
    'Version of the dashboard': system.commit,
  });
