import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { configRejectionText } from '../../src/shared/config-rejection.ts';
import { storePreparingNoticeText, storePreparingUntil, storeReadyTime } from '../../src/shared/store-preparing.ts';

const languages = ['en', 'nl', 'de', 'fr', 'es', 'it'] as const;
const readyAt = '2026-12-13T17:14:27.000Z';
const ready = Date.parse(readyAt);

test('a new store is preparing only while its server ready time is still ahead', () => {
  assert.equal(storePreparingUntil(readyAt, ready - 60_000), ready);
  assert.equal(storePreparingUntil(readyAt, ready), null, 'From the ready time on, nothing is shown');
  assert.equal(storePreparingUntil(readyAt, ready + 60_000), null);
  for (const absent of [undefined, null, '', 'soon', 42]) assert.equal(storePreparingUntil(absent, ready - 1), null);
});

test('the notice says when the merchant can publish, before any publish, without saying nothing was published', () => {
  const time = (locale: string) =>
    new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(
      new Date('2026-12-13T17:15:00.000Z'),
    );
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(new Date('2026-12-13T17:15:00.000Z'))
    .find((part) => part.type === 'timeZoneName')?.value;
  assert.equal(
    storePreparingNoticeText(ready, createAdminTranslator('en').t, 'en-US', 'editor'),
    `Your store is still being set up for product customization: Shopify needs some time to start Insignia in your cart and checkout. You can publish from ${time('en-US')} ${zone}.`,
  );
  assert.equal(
    storePreparingNoticeText(ready, createAdminTranslator('en').t, 'en-US', 'home'),
    `Your store is still being set up for product customization: Shopify needs some time to start Insignia in your cart and checkout. You can publish products from ${time('en-US')} ${zone}.`,
  );
  for (const language of languages)
    for (const surface of ['editor', 'home'] as const) {
      const text = storePreparingNoticeText(ready, createAdminTranslator(language).t, language, surface);
      assert.ok(text.includes(time(language)), `${language} ${surface}: ${text}`);
      assert.doesNotMatch(text, /\{\{|\}\}|_one|_other|placementWorkflowPreview|notice\./, `${language} ${surface}`);
      assert.doesNotMatch(
        text,
        /nothing was published|niets gepubliceerd|nichts veröffentlicht|rien n’a été publié|no se ha publicado|non è stato pubblicato/,
        language,
      );
    }
});

test('the ready time is rounded up to a whole minute, the same in the notices and the refusal', () => {
  const { t } = createAdminTranslator('en');
  const shown = (at: Date) => [
    storePreparingNoticeText(at.getTime(), t, 'en-GB', 'editor'),
    storePreparingNoticeText(at.getTime(), t, 'en-GB', 'home'),
    configRejectionText({ code: 'STORE_PREPARING', reason: '', path: null, readyAt: at.toISOString() }, t, 'en-GB'),
  ];
  for (const [at, time] of [
    [new Date(2026, 11, 14, 18, 50, 58), '18:51'],
    [new Date(2026, 11, 14, 18, 50, 0, 1), '18:51'],
    [new Date(2026, 11, 14, 18, 50), '18:50'],
    [new Date(2026, 11, 14, 18, 59, 30), '19:00'],
  ] as const)
    for (const text of shown(at))
      assert.match(text, new RegExp(`from ${time} \\S+\\.$`), `${at.toISOString()}: ${text}`);
  assert.equal(storeReadyTime(new Date(2026, 11, 14, 12, 59, 30).getTime(), 'en-GB').count, 13);
});

test('the ready time names the merchant’s time zone, in every language', () => {
  for (const language of languages) {
    const zone = new Intl.DateTimeFormat(language, { timeZoneName: 'short' })
      .formatToParts(ready)
      .find((part) => part.type === 'timeZoneName')?.value;
    assert.ok(zone, language);
    for (const surface of ['editor', 'home'] as const)
      assert.ok(
        storePreparingNoticeText(ready, createAdminTranslator(language).t, language, surface).includes(zone),
        `${language} ${surface}`,
      );
    assert.ok(
      configRejectionText(
        { code: 'STORE_PREPARING', reason: '', path: null, readyAt },
        createAdminTranslator(language).t,
        language,
      ).includes(zone),
      `${language} refusal`,
    );
  }
});

test('the ready time reads naturally at one o’clock in Spanish and Italian', () => {
  const at = (hour: number) => new Date(2026, 11, 13, hour, 5).getTime();
  const text = (language: string, hour: number, surface: 'editor' | 'home') =>
    storePreparingNoticeText(at(hour), createAdminTranslator(language).t, language, surface);
  for (const surface of ['editor', 'home'] as const) {
    assert.match(text('es', 1, surface), /a partir de la 1:05 \S+\.$/);
    assert.match(text('es', 13, surface), /a partir de las 13:05 \S+\.$/);
    assert.match(text('it', 1, surface), /dall'1:05 \S+\.$/);
    assert.match(text('it', 13, surface), /dalle 13:05 \S+\.$/);
  }
});
