const ZONE = 'Europe/Amsterdam';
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
/** A person signs in with an address; the screens show the part before the @. */
export function personName(address: string): string {
  const name = address.split('@')[0] ?? address;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
/** Every store's address ends the same, so lists leave that part out. */
export const shortDomain = (domain: string) => domain.replace(/\.myshopify\.com$/, '');
