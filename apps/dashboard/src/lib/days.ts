import { DAY } from './format.ts';

/** Calendar days in UTC, as `2026-12-29`. */
export const utcDay = (time: Date) => time.toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => utcDay(new Date(Date.parse(day) + days * DAY));
export const daysBetween = (from: string, until: string) =>
  Math.max(0, Math.round((Date.parse(until) - Date.parse(from)) / DAY));
export const daysFrom = (first: string, count: number) => Array.from({ length: count }, (_, at) => addDays(first, at));
const short = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const long = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'long' });
const longName = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long' });
/** "29 December" */
export const longDay = (day: string) => longName.format(new Date(day));
/** "29 December 2026" */
export const fullDay = (day: string) => long.format(new Date(day));
const month = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' });
/** "Dec", of `2026-12`. */
export const monthName = (yearMonth: string) => month.format(new Date(`${yearMonth}-01`));
const longMonth = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short', year: 'numeric' });
/** "Dec 2026", of any day in it. */
export const monthOf = (day: string) => longMonth.format(new Date(day));
/** "29 Dec" */
export const dayName = (day: string) => short.format(new Date(day));
/** The day on which the charts count a moment, with the year when it is long ago. */
export function chartDay(time: string, now: Date): string {
  const day = utcDay(new Date(time));
  return now.getTime() - Date.parse(day) < 300 * DAY ? dayName(day) : `${dayName(day)} ${day.slice(0, 4)}`;
}
