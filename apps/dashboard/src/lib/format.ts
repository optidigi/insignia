export const DAY = 24 * 60 * 60_000;
export const ZONE = 'Europe/Amsterdam';
const day = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric' });
const moment = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE,
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

export const count = (value: number, one: string, many = `${one}s`) =>
  `${value.toLocaleString('en-GB')} ${value === 1 ? one : many}`;
/** When not every one was counted: "12+ times", or "at least 1 time". */
export const atLeast = (value: number, one: string) =>
  value > 1 ? `${value}+ ${one}s` : `at least ${count(value, one)}`;
/** "+12", "−3" or "0" */
export const signed = (value: number) =>
  value ? `${value > 0 ? '+' : '−'}${Math.abs(value).toLocaleString('en-GB')}` : '0';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });
export const formatClock = (time: Date) => clock.format(time);
export function greeting(time: Date) {
  const hour = Number(formatClock(time).slice(0, 2));
  return hour < 5 || hour >= 18 ? 'Good evening' : hour < 12 ? 'Good morning' : 'Good afternoon';
}
export const formatDay = (time: string | Date) => day.format(new Date(time));
export const formatMoment = (time: string | Date) => moment.format(new Date(time));

/** "3 hours", without "ago". */
export function duration(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return count(minutes, 'minute');
  if (minutes < 48 * 60) return count(Math.floor(minutes / 60), 'hour');
  return count(Math.floor(minutes / 1440), 'day');
}
export const since = (time: string, now: Date) => duration(now.getTime() - Date.parse(time));
/** "3 min ago" */
export function ago(time: string, now: Date): string {
  const milliseconds = now.getTime() - Date.parse(time);
  if (milliseconds < 60_000) return 'just now';
  if (milliseconds >= DAY) {
    const yesterday = formatDay(time) === formatDay(new Date(now.getTime() - DAY));
    return yesterday ? 'yesterday' : `${count(Math.floor(milliseconds / DAY), 'day')} ago`;
  }
  return `${duration(milliseconds).replace(/ minutes?$/, ' min')} ago`;
}
/** A person signs in with an address; the screens show the part before the @. */
export function personName(address: string): string {
  const name = address.split('@')[0] ?? address;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
/** Every store's address ends the same, so lists leave that part out. */
export const shortDomain = (domain: string) => domain.replace(/\.myshopify\.com$/, '');
const near = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, day: 'numeric', month: 'short' });
/** "16 Oct", with its year when that isn't this one. */
export const shortDay = (time: string, now: Date) =>
  now.getTime() - Date.parse(time) < 300 * DAY ? near.format(new Date(time)) : formatDay(time);
