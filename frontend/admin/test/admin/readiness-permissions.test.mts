import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { permissionNeeds, withImpliedReadScopes } from '../../src/islands/permissions-state.ts';

test('a row that could not be confirmed never reads like one that was not checked', () => {
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'] as const) {
    const { t } = createAdminTranslator(locale);
    assert.notEqual(
      t('settings:readinessPermissions.notVerified'),
      t('settings:readinessPermissions.notChecked'),
      locale,
    );
  }
});

test('a granted write scope counts as its read scope, never the other way round', () => {
  assert.deepEqual(withImpliedReadScopes(['write_validations', 'read_orders']), [
    'write_validations',
    'read_validations',
    'read_orders',
  ]);
});

test('a missing permission counts only when Shopify lets Insignia ask for it', () => {
  const all = ['write_products', 'write_cart_transforms', 'write_validations'];
  const missing = (granted: string[], optional: string[] = []) => {
    const { checkout, product } = permissionNeeds({ granted, optional });
    return [...checkout, ...product];
  };
  assert.deepEqual(missing(all), []);
  assert.deepEqual(missing(all.slice(1), ['write_products']), ['write_products']);
  assert.throws(() => missing(all.slice(1)));
});
