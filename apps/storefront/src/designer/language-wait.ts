import { prepareCustomerLocale } from '@insignia/ui-localization/customer';

/** How long the Designer waits for its language chunk, as for its UI font; then it reads English. */
export const LANGUAGE_WAIT_LIMIT_MS = 3000;
/** Languages whose wait already ran out in this document: later waits do not hold the Designer again. */
const expired = new Set<string>();

/**
 * Loads the catalog of a Designer language (each language but English is its own chunk), waiting at most
 * LANGUAGE_WAIT_LIMIT_MS. A failed or hung chunk leaves that language unloaded, so the Designer reads English;
 * a chunk that arrives later is used from then on.
 */
export function prepareLanguageWithin(locale: string): Promise<void> {
  const prepared = prepareCustomerLocale(locale).catch(() => {});
  if (expired.has(locale)) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    prepared,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired.add(locale);
        resolve();
      }, LANGUAGE_WAIT_LIMIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}
