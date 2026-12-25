import { PurchaseListViewSchema as BackendPurchaseListSchema } from '@insignia/contracts';
import { z } from 'zod';

export const PurchaseListViewSchema = BackendPurchaseListSchema.extend({
  timeZone: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, 'Invalid time zone')
    .optional(),
});

/** Shopify gives a "Default Title" variant no title, so a resolved line shows no label. */
export function purchasedVariantLabel(
  line: { title?: string | null; variantTitle?: string | null } | undefined,
  unavailable: string,
): string | null {
  if (line?.variantTitle) return line.variantTitle;
  return line?.title ? null : unavailable;
}

export { PurchaseOriginalDownloadSchema } from '@insignia/contracts';

const DAY_MS = 86_400_000;
export function artworkDeletionWarning(expiresAt: string, now: number): 'warning' | 'critical' | null {
  const left = Date.parse(expiresAt) - now;
  if (!(left > 0) || left > 30 * DAY_MS) return null;
  return left <= 7 * DAY_MS ? 'critical' : 'warning';
}
export function formatOrderEditedDate(locale: string, value: string, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: timeZone ?? 'UTC' }).format(new Date(value));
}
export function formatShopDateTime(
  locale: string,
  value: string | Date,
  timeZone: string | undefined,
  utcLabel: (date: string) => string,
): string {
  const instant = typeof value === 'string' ? new Date(value) : value;
  if (!timeZone)
    return utcLabel(
      new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(instant),
    );
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  }).format(instant);
}
