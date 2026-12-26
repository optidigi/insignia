import { prepareCustomerLocale } from '@insignia/ui-localization/customer';

export const LANGUAGE_WAIT_LIMIT_MS = 3000;
/** Later waits don't hold the Designer again for a language whose wait already ran out. */
const expired = new Set<string>();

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
