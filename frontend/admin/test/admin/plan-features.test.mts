import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logoLaterSetting, planFeatures } from '../../src/shared/plan-features.ts';

const free = { productionTools: false, setupCopy: false, logoLater: false };
const standard = { ...free };
const pro = { productionTools: true, setupCopy: true, logoLater: true };

test('each monthly plan grants artwork after checkout only on Pro', () => {
  assert.deepEqual(planFeatures(true, free), {
    productionTools: false,
    setupCopy: false,
    logoLater: false,
    productionToolsUpgrade: true,
    setupCopyUpgrade: true,
  });
  assert.deepEqual(planFeatures(true, standard), {
    productionTools: false,
    setupCopy: false,
    logoLater: false,
    productionToolsUpgrade: true,
    setupCopyUpgrade: true,
  });
  assert.deepEqual(planFeatures(true, pro), {
    ...pro,
    productionToolsUpgrade: false,
    setupCopyUpgrade: false,
  });
});

test('without monthly billing every feature is allowed, as production tools already are', () => {
  assert.deepEqual(planFeatures(false, null), {
    productionTools: true,
    setupCopy: true,
    logoLater: true,
    productionToolsUpgrade: false,
    setupCopyUpgrade: false,
  });
  assert.deepEqual(planFeatures(false, free), {
    productionTools: true,
    setupCopy: true,
    logoLater: true,
    productionToolsUpgrade: false,
    setupCopyUpgrade: false,
  });
});

test('before the plan is known, artwork after checkout is not called a Pro feature', () => {
  assert.deepEqual(planFeatures(true, null), {
    productionTools: false,
    setupCopy: false,
    logoLater: null,
    productionToolsUpgrade: false,
    setupCopyUpgrade: false,
  });
  assert.deepEqual(planFeatures(true, { productionTools: true, setupCopy: true }), {
    productionTools: true,
    setupCopy: true,
    logoLater: null,
    productionToolsUpgrade: false,
    setupCopyUpgrade: false,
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

test('copying a setup can be given or taken without the batch tools', () => {
  assert.deepEqual(planFeatures(true, { ...free, setupCopy: true }), {
    ...free,
    setupCopy: true,
    productionToolsUpgrade: true,
    setupCopyUpgrade: false,
  });
  assert.deepEqual(planFeatures(true, { ...pro, setupCopy: false }), {
    ...pro,
    setupCopy: false,
    productionToolsUpgrade: false,
    setupCopyUpgrade: true,
  });
});

test('production tools are called Pro-only only when the plan is known to lack them', () => {
  assert.equal(planFeatures(true, { productionTools: false }).productionToolsUpgrade, false);
  assert.equal(planFeatures(true, null).productionToolsUpgrade, false);
  assert.equal(planFeatures(true, { productionTools: false }).productionTools, false);
});
