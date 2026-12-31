import { DAY } from './format.ts';

/** Calendar days in UTC, as `2026-12-29`. */
export const utcDay = (time: Date) => time.toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => utcDay(new Date(Date.parse(day) + days * DAY));
export const daysBetween = (from: string, until: string) =>
  Math.max(0, Math.round((Date.parse(until) - Date.parse(from)) / DAY));
export const daysFrom = (first: string, count: number) => Array.from({ length: count }, (_, at) => addDays(first, at));
const short = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const long = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'long' });
/** "29 December 2026" */
export const fullDay = (day: string) => long.format(new Date(day));
const month = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' });
/** "Dec", of `2026-12`. */
export const monthName = (yearMonth: string) => month.format(new Date(`${yearMonth}-01`));
/** "29 Dec" */
export const dayName = (day: string) => short.format(new Date(day));
