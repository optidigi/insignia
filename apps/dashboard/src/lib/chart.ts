import { addDays, dayName, monthOf } from './days.ts';

/** Round lines up to the first one that is at least `most`: three or four. */
export function scaleOf(most: number): { top: number; lines: number[] } {
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, most / 2)));
  const step = Math.max(1, [1, 2, 5, 10].map((one) => one * unit).find((one) => most / one <= 3) ?? unit * 10);
  const top = Math.ceil(most / step) * step;
  return { top, lines: Array.from({ length: Math.round(top / step) + 1 }, (_, at) => at * step) };
}

/** What one bar stands for. `open`: a month that isn't over. */
export type ChartPart<Day> = { days: Day[]; name: string; open: boolean };
/** The days of a chart: one by one up to `single`, then per week up to half a year, and then per month. The last week is
 * whole, so the first one can be shorter. */
export function partsOf<Day extends { day: string }>(
  days: readonly Day[],
  single = 31,
): { per: 'day' | 'week' | 'month'; parts: ChartPart<Day>[] } {
  if (days.length > 183) {
    const months = [...Map.groupBy(days, ({ day }) => day.slice(0, 7)).values()];
    const parts = months.map((some) => {
      const last = some.at(-1)?.day ?? '';
      const open = addDays(last, 1).slice(0, 7) === last.slice(0, 7);
      return { days: some, name: `${monthOf(last)}${open ? ' so far' : ''}`, open };
    });
    return { per: 'month', parts };
  }
  const size = days.length > single ? 7 : 1;
  const parts: ChartPart<Day>[] = [];
  for (let end = days.length; end > 0; end -= size) {
    const some = days.slice(Math.max(0, end - size), end);
    const [first = '', last = ''] = [some[0]?.day, some.at(-1)?.day];
    const name = first === last ? dayName(first) : `${dayName(first)} to ${dayName(last)}`;
    parts.unshift({ days: some, name, open: false });
  }
  return { per: size === 7 ? 'week' : 'day', parts };
}
