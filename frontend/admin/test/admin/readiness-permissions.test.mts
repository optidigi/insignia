import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import {
  initialPermissionState,
  permissionNeeds,
  permissionReducer,
  withImpliedReadScopes,
} from '../../src/islands/permissions-state.ts';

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

test('a declined permission blocks product access only when the access read depends on it', () => {
  for (const [product, checkout, blocked] of [
    [['read_publications'], [], false],
    [['write_products', 'read_publications'], [], true],
    [[], ['read_validations'], true],
  ] as const) {
    const started = permissionReducer(initialPermissionState(), {
      type: 'operation-started',
      attempt: 1,
      operation: checkout.length ? 'checkout-consent' : 'product-consent',
    });
    const declined = permissionReducer(started, {
      type: 'consent-declined',
      attempt: 1,
      requested: { product: [...product], checkout: [...checkout] },
    });
    assert.equal(declined.blocked, blocked, [...product, ...checkout].join());
  }
});

test('a missing permission counts only when Shopify lets Insignia ask for it', () => {
  const all = ['write_products', 'read_publications', 'write_cart_transforms', 'write_validations'];
  const missing = (granted: string[], optional: string[] = []) => {
    const { checkout, product } = permissionNeeds({ granted, optional });
    return [...checkout, ...product];
  };
  assert.deepEqual(missing(all), []);
  assert.deepEqual(missing(all.slice(1), ['write_products']), ['write_products']);
  assert.throws(() => missing(all.slice(1)));
});
