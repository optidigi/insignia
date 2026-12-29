import { DAY, ZONE } from './format.ts';

/** Calendar days, as `2026-12-29`. */
const local = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
/** The day it is, or was, for the owners. */
export const dayOf = (time: string | Date) => local.format(new Date(time));
export const utcDay = (time: Date) => time.toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => utcDay(new Date(Date.parse(day) + days * DAY));
export const daysBetween = (from: string, until: string) =>
  Math.max(0, Math.round((Date.parse(until) - Date.parse(from)) / DAY));
export const daysFrom = (first: string, count: number) => Array.from({ length: count }, (_, at) => addDays(first, at));
/** Monday to Sunday, as far as they are among these days. */
export function weeks(days: readonly string[]): string[][] {
  const found: string[][] = [];
  for (const day of days) {
    const week = found.at(-1);
    if (week && new Date(day).getUTCDay() !== 1) week.push(day);
    else found.push([day]);
  }
  return found;
}
const short = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const long = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'long' });
/** "29 December 2026" */
export const fullDay = (day: string) => long.format(new Date(day));
/** "29 Dec" */
export const dayName = (day: string) => short.format(new Date(day));
