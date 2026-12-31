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

/** The line on top: who uses it, and whether there are days enough to compare. No winners and no percentages. Null without stores to
 * compare. */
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
      ? 'Who uses it can’t be read now.'
      : !uses.length
        ? 'Its use isn’t counted.'
        : using
          ? `${using} of ${uses.length} ${using === 1 ? 'uses' : 'use'} it.`
          : first >= usedFrom
            ? 'Nobody used it yet.'
            : `Nobody used it since ${fullDay(usedFrom)}.`;
  const compare = early
    ? `On ${fullDay(enoughOn)} ${together ? 'there are' : 'the first store has'} ${ENOUGH} days to compare.`
    : enough === helped.length
      ? `The ${ENOUGH} days before are next to the first ${ENOUGH} days since.`
      : `${enough} of ${count(helped.length, 'store')} ${enough === 1 ? 'has' : 'have'} ${ENOUGH} days to compare.`;
  return {
    early,
    title: `${says}${early ? ' Too early to say more.' : ''}`,
    note: `We ${together ? 'gave it' : 'first gave it'} on ${fullDay(first)}. ${compare}`,
  };
}
