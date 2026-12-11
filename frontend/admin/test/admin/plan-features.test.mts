import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logoLaterSetting, planFeatures } from '../../src/shared/plan-features.ts';

// What /api/admin/billing reports for each monthly plan.
const free = { productionTools: false, logoLater: false };
const standard = { productionTools: false, logoLater: false };
const pro = { productionTools: true, logoLater: true };

test('each monthly plan grants artwork after checkout only on Pro', () => {
  assert.deepEqual(planFeatures(true, free), { productionTools: false, logoLater: false });
  assert.deepEqual(planFeatures(true, standard), { productionTools: false, logoLater: false });
  assert.deepEqual(planFeatures(true, pro), { productionTools: true, logoLater: true });
});

test('without monthly billing every feature is allowed, as production tools already are', () => {
  assert.deepEqual(planFeatures(false, null), { productionTools: true, logoLater: true });
  assert.deepEqual(planFeatures(false, free), { productionTools: true, logoLater: true });
});

test('before the plan is known, artwork after checkout is not called a Pro feature', () => {
  assert.deepEqual(planFeatures(true, null), { productionTools: false, logoLater: null });
  // An older server that does not send the field.
  assert.deepEqual(planFeatures(true, { productionTools: true }), { productionTools: true, logoLater: null });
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
