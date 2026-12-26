import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import { useEffect, useState } from 'preact/hooks';

type Translate = AdminLocaleSnapshot['t'];

export function storePreparingUntil(readyAt: unknown, now: number): number | null {
  const at = typeof readyAt === 'string' ? Date.parse(readyAt) : Number.NaN;
  return Number.isFinite(at) && now < at ? at : null;
}

/** The hour as shown picks the grammar some languages need (Spanish "la 1:05", "las 13:05"). Rounded up, so that a
 * publish at the shown time is not refused. */
export function storeReadyTime(readyAt: number, formatLocale: string): { time: string; count: number } {
  const format = new Intl.DateTimeFormat(formatLocale, { hour: 'numeric', minute: '2-digit' });
  const shown = Math.ceil(readyAt / 60_000) * 60_000;
  const hour = Number.parseInt(format.formatToParts(shown).find((part) => part.type === 'hour')?.value ?? '', 10);
  return { time: format.format(shown), count: Number.isFinite(hour) ? hour : 0 };
}

export function storePreparingNoticeText(
  readyAt: number,
  t: Translate,
  formatLocale: string,
  surface: 'editor' | 'home',
): string {
  return t(
    surface === 'editor' ? 'editor:placementWorkflowPreview.storePreparingNotice' : 'home:notice.storePreparing',
    storeReadyTime(readyAt, formatLocale),
  );
}

export function useStorePreparingUntil(readyAt: unknown): number | null {
  const [now, setNow] = useState(() => Date.now());
  const until = storePreparingUntil(readyAt, now);
  useEffect(() => {
    if (until === null) return;
    // Timers clamp long delays; a far ready time just re-checks later.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(until - Date.now(), 0) + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [until]);
  return until;
}
