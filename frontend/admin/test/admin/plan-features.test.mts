import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logoLaterSetting, planFeatures } from '../../src/shared/plan-features.ts';

// What /api/admin/billing reports for each monthly plan.
const free = { productionTools: false, logoLater: false };
const standard = { productionTools: false, logoLater: false };
const pro = { productionTools: true, logoLater: true };

test('each monthly plan grants artwork after checkout only on Pro', () => {
  assert.deepEqual(planFeatures(true, free), {
    productionTools: false,
    logoLater: false,
    productionToolsUpgrade: true,
  });
  assert.deepEqual(planFeatures(true, standard), {
    productionTools: false,
    logoLater: false,
    productionToolsUpgrade: true,
  });
  assert.deepEqual(planFeatures(true, pro), { productionTools: true, logoLater: true, productionToolsUpgrade: false });
});

test('without monthly billing every feature is allowed, as production tools already are', () => {
  assert.deepEqual(planFeatures(false, null), {
    productionTools: true,
    logoLater: true,
    productionToolsUpgrade: false,
  });
  assert.deepEqual(planFeatures(false, free), {
    productionTools: true,
    logoLater: true,
    productionToolsUpgrade: false,
  });
});

test('before the plan is known, artwork after checkout is not called a Pro feature', () => {
  assert.deepEqual(planFeatures(true, null), {
    productionTools: false,
    logoLater: null,
    productionToolsUpgrade: false,
  });
  // An older server that does not send the field.
  assert.deepEqual(planFeatures(true, { productionTools: true }), {
    productionTools: true,
    logoLater: null,
    productionToolsUpgrade: false,
  });
});

test('the editor switch: available on Pro, unavailable on Free and Standard, and still turnable off after a downgrade', () => {
  const state = (view: typeof pro, on: boolean) => logoLaterSetting(planFeatures(true, view).logoLater, on);
  assert.equal(state(pro, false), 'available');
  assert.equal(state(pro, true), 'available');
  for (const plan of [free, standard]) {
    assert.equal(state(plan, false), 'upgrade');
    assert.equal(state(plan, true), 'turn-off');
  }
  assert.equal(logoLaterSetting(null, false), 'available');
  assert.equal(logoLaterSetting(null, true), 'available');
});

test('production tools are called Pro-only only when the plan is known to lack them', () => {
  // Stale, missing or unrecognized plans: billing sends productionTools false and leaves logoLater out.
  assert.equal(planFeatures(true, { productionTools: false }).productionToolsUpgrade, false);
  assert.equal(planFeatures(true, null).productionToolsUpgrade, false);
  // The actions stay disabled while the plan is unknown, as before.
  assert.equal(planFeatures(true, { productionTools: false }).productionTools, false);
});
