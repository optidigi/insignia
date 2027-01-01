import { ENOUGH } from '../data/helped.ts';
import type { FeatureDetail } from '../data/types.ts';
import { dayName, fullDay, utcDay } from './days.ts';
import { count } from './format.ts';

type Row = FeatureDetail['helped'][number];
/** On how many of the counted days a store used it since it was given. Null: that can't be known. */
export const usedDays = ({ store, help }: Row) => store.used && store.used.filter((day) => day >= help.given).length;
/** Never says that a store didn't use it on days that weren't counted. */
export const unusedText = (since: string | null, { usedFrom }: Pick<FeatureDetail, 'usedFrom'>) =>
  since && utcDay(new Date(since)) >= usedFrom ? 'not yet' : `not since ${dayName(usedFrom)}`;

/** Who uses it most comes first; what can't be known comes last. */
export const sortHelped = (rows: readonly Row[]) =>
  [...rows].sort((a, b) => (usedDays(b) ?? -1) - (usedDays(a) ?? -1) || a.store.domain.localeCompare(b.store.domain));

/** The line on top: who uses it, and whether there are days enough to compare. No winners and no percentages.
 * Null without stores to compare. */
export function helpVerdict(detail: Pick<FeatureDetail, 'helped' | 'usedFrom' | 'used'>) {
  const { helped, usedFrom, used } = detail;
  if (!helped.length) return null;
  const uses = helped.map(usedDays).filter((days) => days !== null);
  const using = uses.filter(Boolean).length;
  const early = helped.every(({ help }) => help.days < ENOUGH);
  const enough = helped.filter(({ help }) => help.days === ENOUGH).length;
  const [first = ''] = helped.map(({ help }) => help.given).sort();
  const [enoughOn = ''] = helped.map(({ help }) => help.enoughOn).sort();
  const together = helped.every(({ help }) => help.given === first);
  const says =
    used.state !== 'read'
      ? 'Use unknown now.'
      : !uses.length
        ? 'Use not counted.'
        : using
          ? `Used by ${using} of ${count(uses.length, 'store')}.`
          : first >= usedFrom
            ? 'Not used yet.'
            : `Not used since ${fullDay(usedFrom)}.`;
  const compare = early
    ? ` Orders can be compared from ${fullDay(enoughOn)}.`
    : enough === helped.length
      ? ''
      : ` ${ENOUGH} days to compare: ${enough} of ${count(helped.length, 'store')}.`;
  return {
    early,
    title: `${says}${early ? ' Too early to compare orders.' : ''}`,
    note: `${together ? 'Given' : 'First given'} on ${fullDay(first)}.${compare}`,
  };
}
