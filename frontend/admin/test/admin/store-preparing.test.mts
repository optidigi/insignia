import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { storePreparingNoticeText, storePreparingUntil } from '../../src/shared/store-preparing.ts';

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
    new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(ready));
  assert.equal(
    storePreparingNoticeText(ready, createAdminTranslator('en').t, 'en-US', 'editor'),
    `Your store is still being set up for product customization. You can publish from ${time('en-US')}.`,
  );
  assert.equal(
    storePreparingNoticeText(ready, createAdminTranslator('en').t, 'en-US', 'home'),
    `Your store is still being set up for product customization. You can publish products from ${time('en-US')}.`,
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

test('the ready time reads naturally at one o’clock in Spanish and Italian', () => {
  const at = (hour: number) => new Date(2026, 11, 13, hour, 5).getTime();
  const text = (language: string, hour: number, surface: 'editor' | 'home') =>
    storePreparingNoticeText(at(hour), createAdminTranslator(language).t, language, surface);
  for (const surface of ['editor', 'home'] as const) {
    assert.match(text('es', 1, surface), /a partir de la 1:05\.$/);
    assert.match(text('es', 13, surface), /a partir de las 13:05\.$/);
    assert.match(text('it', 1, surface), /dall'1:05\.$/);
    assert.match(text('it', 13, surface), /dalle 13:05\.$/);
  }
});
