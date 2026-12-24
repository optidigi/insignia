import { describe, expect, it } from 'vitest';
import { createAdminTranslator } from './admin.js';
import de from './catalogs/de/customer.json' with { type: 'json' };
import en from './catalogs/en/customer.json' with { type: 'json' };
import es from './catalogs/es/customer.json' with { type: 'json' };
import fr from './catalogs/fr/customer.json' with { type: 'json' };
import italian from './catalogs/it/customer.json' with { type: 'json' };
import nl from './catalogs/nl/customer.json' with { type: 'json' };
import { createCustomerLocaleController, createCustomerTranslator, customerMessage } from './customer.js';

/** The count and its grouped text, as every item-count message receives them. */
const items = (count: number) => ({ count, formattedCount: new Intl.NumberFormat('en').format(count) });

describe('audience-scoped translators', () => {
  it('translates synchronously with a fresh customer instance', () => {
    const first = createCustomerTranslator('en');
    const second = createCustomerTranslator('nl-NL');

    expect(first.t('customer:quantities.quantityCount', items(1))).toBe('1 item');
    expect(second).not.toBe(first);
    expect(second.t('customer:quantities.quantityCount', items(2))).toBe('2 artikelen');
    expect(second).toMatchObject({
      requestedLocale: 'nl-NL',
      activeLanguage: 'nl',
      formatLocale: 'nl-NL',
      lang: 'nl',
    });
  });

  it('counts the same customized items with one unit word on Quantities and Review', () => {
    for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
      for (const count of [1, 3]) {
        const { t } = createCustomerTranslator(locale);
        expect(t('customer:quantities.quantityCount', items(count)), `${locale} ${count}`).toBe(
          t('customer:review.itemCount', items(count)),
        );
      }
  });

  it('keeps Spanish diseño for the artwork and personalización for the whole or saved design', () => {
    const { t } = createCustomerTranslator('es');
    const artwork = [t('customer:steps.artwork'), t('customer:artwork.chooseArtwork'), t('customer:review.artwork')];
    for (const text of artwork) expect(text).toMatch(/diseño/i);
    const wholeDesign = [
      t('customer:recovery.editDesign'),
      t('customer:recovery.positionInvalid').replace(/^.*?\. /, ''),
      t('customer:chrome.skipToDesignControls'),
      t('customer:chrome.designControls'),
      t('customer:review.designTotals'),
      t('customer:review.currentDesign'),
      t('customer:validation.checkDesign'),
      t('customer:recovery.cartCommitFailed'),
      t('customer:recovery.cartRejected'),
      t('customer:recovery.cartRejectedStock'),
      t('customer:recovery.cartUndoneStock'),
      t('customer:recovery.cartUnconfirmed'),
      t('customer:recovery.busy'),
      t('customer:recovery.unavailable'),
      t('customer:host.discardHelp'),
      t('customer:host.savedDesigns'),
      t('customer:host.openSaved'),
      t('customer:host.startNew'),
      t('customer:close.help'),
      t('customer:resume.help'),
    ];
    for (const text of wholeDesign) {
      expect(text).toMatch(/personalizaci(ón|ones)/i);
      expect(text).not.toMatch(/diseño/i);
    }
    expect(t('customer:host.startNew')).toBe(t('customer:resume.startNew'));
  });

  it('calls the whole a customization, never a design, in every language', () => {
    // Dutch and Spanish call the artwork itself an "ontwerp" and a "diseño".
    const artwork: Record<string, RegExp> = { nl: /ontwerp/i, es: /diseñ/i };
    for (const [locale, catalog] of Object.entries({ en, nl, de, fr, es, it: italian })) {
      const texts = (value: unknown, key = ''): [string, string][] =>
        typeof value === 'string'
          ? [[key, value]]
          : Object.entries(value as object).flatMap(([name, child]) => texts(child, key ? `${key}.${name}` : name));
      const english = new Map(texts(en));
      for (const [key, text] of texts(catalog)) {
        const said = artwork[locale];
        if (said?.test(text)) expect(english.get(key), `${locale} ${key}`).toMatch(/artwork|decoration size/i);
        else expect(text, `${locale} ${key}`).not.toMatch(/design|création|entwurf|disegn/i);
      }
    }
  });

  it.each([
    [
      'en',
      '1 item will be removed from your cart. It can’t be ordered together with this item.',
      '2 items will be removed from your cart. They can’t be ordered together with this item.',
      'Mug will be removed from your cart. It can’t be ordered together with this item.',
    ],
    [
      'nl',
      '1 artikel wordt uit je winkelwagen verwijderd. Het kan niet samen met dit artikel worden besteld.',
      '2 artikelen worden uit je winkelwagen verwijderd. Ze kunnen niet samen met dit artikel worden besteld.',
      'Mug wordt uit je winkelwagen verwijderd. Het kan niet samen met dit artikel worden besteld.',
    ],
    [
      'de',
      '1 Artikel wird aus Ihrem Warenkorb entfernt. Er kann nicht zusammen mit diesem Artikel bestellt werden.',
      '2 Artikel werden aus Ihrem Warenkorb entfernt. Sie können nicht zusammen mit diesem Artikel bestellt werden.',
      'Mug wird aus Ihrem Warenkorb entfernt. Das Produkt kann nicht zusammen mit diesem Artikel bestellt werden.',
    ],
    [
      'fr',
      '1 article sera retiré de votre panier. Il ne peut pas être commandé avec cet article.',
      '2 articles seront retirés de votre panier. Ils ne peuvent pas être commandés avec cet article.',
      'Ce produit sera retiré de votre panier : Mug. Il ne peut pas être commandé avec cet article.',
    ],
    [
      'es',
      'Se eliminará 1 artículo de tu carrito. No se puede pedir junto con este artículo.',
      'Se eliminarán 2 artículos de tu carrito. No se pueden pedir junto con este artículo.',
      'Se eliminará Mug de tu carrito. No se puede pedir junto con este artículo.',
    ],
    [
      'it',
      '1 articolo verrà rimosso dal carrello. Non può essere ordinato insieme a questo articolo.',
      '2 articoli verranno rimossi dal carrello. Non possono essere ordinati insieme a questo articolo.',
      'Questo prodotto verrà rimosso dal carrello: Mug. Non può essere ordinato insieme a questo articolo.',
    ],
  ])('says which items leave the cart and why in %s', (locale, one, several, named) => {
    const { t } = createCustomerTranslator(locale);
    expect(t('customer:review.leaving', { count: 1, formattedCount: '1' })).toBe(one);
    expect(t('customer:review.leaving', { count: 2, formattedCount: '2' })).toBe(several);
    expect(t('customer:review.leavingNamed', { productName: 'Mug' })).toBe(named);
  });

  it('uses an expanded pseudo catalog without changing interpolation values', () => {
    const pseudo = createCustomerTranslator('en-XA', { allowPseudoLocale: true });

    expect(
      pseudo.t('customer:artwork.addArtworkForPosition', {
        positionName: '<front & back>',
      }),
    ).toContain('<front & back>');
    expect(
      pseudo.t('customer:artwork.addArtworkForPosition', {
        positionName: '<front & back>',
      }),
    ).toMatch(/^［/);
    expect(pseudo).toMatchObject({ activeLanguage: 'en-XA', lang: 'en-XA', dir: 'ltr' });
  });

  it('stores a semantic message descriptor and renders it with the active translator', async () => {
    const message = customerMessage('common:resources.remove', { resourceName: 'View' });
    const controller = createCustomerLocaleController('en', { allowPseudoLocale: true });

    expect(controller.getSnapshot().message(message)).toBe('Remove View');
    await controller.setLocale('en-XA');

    expect(controller.getSnapshot().message(message)).toMatch(/^［/);
    expect(message).toEqual({
      key: 'common:resources.remove',
      args: [{ resourceName: 'View' }],
    });
    expect(Object.isFrozen(message)).toBe(true);
    expect(Object.isFrozen(message.args)).toBe(true);
    expect(Object.isFrozen(message.args[0])).toBe(true);
  });

  it('keeps customer and admin resources in separate instances', () => {
    const customer = createCustomerTranslator('en');
    const admin = createAdminTranslator('en');
    const unsafeLookup = customer.t as unknown as (key: string) => string;

    expect(admin.t('products:actions.previewInStore')).toBe('Preview in store');
    expect(customer.t('customer:steps.addToCart')).toBe('Add to cart');
    expect(unsafeLookup('products:actions.previewInStore')).toBe('Unavailable');
  });

  it('uses a safe English fallback for invalid dynamic keys and interpolation values', () => {
    const missingKeys: string[] = [];
    const translator = createCustomerTranslator('en', {
      onMissingKey: (key) => missingKeys.push(key),
    });
    const unsafeLookup = translator.t as unknown as (key: string, values?: unknown) => string;

    expect(unsafeLookup('common:resources.remove')).toBe('Unavailable');
    expect(
      unsafeLookup('common:resources.remove', {
        resourceName: { html: '<img src=x onerror=alert(1)>' },
      }),
    ).toBe('Unavailable');
    expect(unsafeLookup('customer:quantities.quantityCount', { count: 'two' })).toBe('Unavailable');
    expect(missingKeys).toEqual([
      'common:resources.remove',
      'common:resources.remove',
      'customer:quantities.quantityCount',
    ]);
  });

  it('returns plain text for escaped text-node sinks', () => {
    const translator = createCustomerTranslator('en');
    const filename = '<img src=x onerror=alert(1)>.png';

    expect(translator.t('common:resources.remove', { resourceName: filename })).toBe(`Remove ${filename}`);
  });

  it('preserves merchant content containing translation-like syntax literally', () => {
    const translator = createCustomerTranslator('en');
    const filename = '$t(common:actions.close) {{count}} <logo>.svg';
    expect(translator.t('common:resources.remove', { resourceName: filename })).toBe(`Remove ${filename}`);
  });

  it('does not expose a half-prepared language to subscribers', async () => {
    let finishPreparation: (() => void) | undefined;
    const controller = createCustomerLocaleController('en', {
      prepareLocale: async () =>
        new Promise<void>((resolve) => {
          finishPreparation = resolve;
        }),
    });
    const notices: string[] = [];
    controller.subscribe(() => notices.push(controller.getSnapshot().requestedLocale ?? ''));

    const update = controller.setLocale('nl-NL');
    expect(controller.getSnapshot().requestedLocale).toBe('en');
    finishPreparation?.();

    await expect(update).resolves.toEqual({ status: 'activated' });
    expect(notices).toEqual(['nl-NL']);
    expect(controller.getSnapshot()).toMatchObject({ activeLanguage: 'nl', lang: 'nl' });
  });
});
