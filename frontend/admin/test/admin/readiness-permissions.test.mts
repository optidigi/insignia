import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { grantedScopes, withImpliedReadScopes } from '../../src/islands/permissions-state.ts';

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

test('a missing required permission fails the check', () => {
  const all = ['write_products', 'write_cart_transforms', 'write_validations'];
  assert.ok(grantedScopes({ granted: all }).includes('read_validations'));
  for (const missing of all)
    assert.throws(() => grantedScopes({ granted: all.filter((scope) => scope !== missing) }), missing);
});
