import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import { useEffect, useState } from 'preact/hooks';

type Translate = AdminLocaleSnapshot['t'];

/** The server's ready time for a new store still preparing (spec §6.2), while it is ahead of `now`; null
 * when absent, invalid or passed. A publish before it is refused, so nothing is shown from then on. */
export function storePreparingUntil(readyAt: unknown, now: number): number | null {
  const at = typeof readyAt === 'string' ? Date.parse(readyAt) : Number.NaN;
  return Number.isFinite(at) && now < at ? at : null;
}

/** The local time a store can publish from, with the time zone it is in (the merchant may not be in the store's),
 * and the hour as shown: it picks the grammar some languages need before it (Spanish "la 1:05", "las 13:05").
 * Rounded up to a whole minute, so that a publish at the shown time is not refused. */
export function storeReadyTime(readyAt: number, formatLocale: string): { time: string; count: number } {
  const format = new Intl.DateTimeFormat(formatLocale, { hour: 'numeric', minute: '2-digit' });
  const shown = Math.ceil(readyAt / 60_000) * 60_000;
  const hour = Number.parseInt(format.formatToParts(shown).find((part) => part.type === 'hour')?.value ?? '', 10);
  // The zone comes from its own format: asking for it with the time changes some clocks (Italian "01:05").
  const zone = new Intl.DateTimeFormat(formatLocale, { timeZoneName: 'short' })
    .formatToParts(shown)
    .find((part) => part.type === 'timeZoneName')?.value;
  return {
    time: zone ? `${format.format(shown)} ${zone}` : format.format(shown),
    count: Number.isFinite(hour) ? hour : 0,
  };
}

/** The proactive notice before any publish, in the editor or on Home. */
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

/** `storePreparingUntil` for a rendered page: clears itself when the ready time passes while the page is open. */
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
