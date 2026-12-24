import { describe, expect, it } from 'vitest';
import * as bundled from './customer.js';
import { createCustomerLocaleController, createCustomerTranslator, prepareCustomerLocale } from './customer-browser.js';

// The storefront build resolves `@insignia/ui-localization/customer` to this entry: English is part of it, every
// other language is a separate chunk that is fetched only for a buyer who needs it.
describe('customer catalogs loaded per language', () => {
  it('has English at once and loads another language only when asked', async () => {
    expect(createCustomerTranslator('en').t('customer:startup.loading')).toBe('Loading customization…');
    // Not loaded yet: the translator answers in English rather than with keys or a half-loaded language.
    expect(createCustomerTranslator('de-DE')).toMatchObject({ activeLanguage: 'en', lang: 'en' });
    await prepareCustomerLocale('de-DE');
    const german = createCustomerTranslator('de-DE');
    expect(german).toMatchObject({ activeLanguage: 'de', lang: 'de', formatLocale: 'de-DE' });
    expect(german.t('customer:startup.loading')).toBe(
      bundled.createCustomerTranslator('de').t('customer:startup.loading'),
    );
    expect(german.t('customer:startup.loading')).not.toBe('Loading customization…');
  });

  it('a locale controller loads the language it switches to before activating it', async () => {
    const controller = createCustomerLocaleController('en');
    expect(await controller.setLocale('it-IT')).toEqual({ status: 'activated' });
    expect(controller.getSnapshot()).toMatchObject({ activeLanguage: 'it', lang: 'it' });
    expect(controller.getSnapshot().t('customer:close.title')).toBe('Chiudere senza aggiungere al carrello?');
  });

  it('a merchant wording overlay for a loaded language still applies', async () => {
    await prepareCustomerLocale('nl-NL');
    const overlay = { locale: 'nl-NL', messages: { 'customer:startup.loading': { message: 'Even geduld…' } } };
    expect(createCustomerTranslator('nl-NL', { wordingOverlay: overlay }).t('customer:startup.loading')).toBe(
      'Even geduld…',
    );
  });

  it('an unsupported locale loads nothing and reads English', async () => {
    await expect(prepareCustomerLocale('pl-PL')).resolves.toBeUndefined();
    expect(createCustomerTranslator('pl-PL').t('customer:startup.loading')).toBe('Loading customization…');
  });

  it('the bundled entry has every language already', async () => {
    await expect(bundled.prepareCustomerLocale('fr')).resolves.toBeUndefined();
    expect(bundled.createCustomerTranslator('es')).toMatchObject({ activeLanguage: 'es' });
  });
});
