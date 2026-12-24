import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uniqueCopyName } from '../../src/shared/copy-name.mts';

test('the copy of a copy counts on from the first name', () => {
  const names = ['View 1'];
  for (const expected of ['View 1 (copy)', 'View 1 (copy 2)', 'View 1 (copy 3)']) {
    names.push(uniqueCopyName(names.at(-1) ?? '', names, 60, true, 'View'));
    assert.equal(names.at(-1), expected);
  }
  // Names from before this rule, and a free number.
  assert.equal(uniqueCopyName('Front (copy) (copy) (copy 2)', [], 60, true, 'View'), 'Front (copy)');
  assert.equal(
    uniqueCopyName('Front (copy 2)', ['front (COPY)', 'Front (copy 2)'], 60, true, 'View'),
    'Front (copy 3)',
  );
  // Only the end of the name counts, and a name of nothing else keeps a name.
  assert.equal(uniqueCopyName('(copy) of front', [], 60, true, 'View'), '(copy) of front (copy)');
  assert.equal(uniqueCopyName('(copy)', [], 60, true, 'View'), 'View (copy)');
});

test('a copy’s name stays within its maximum length, also when it counts on', () => {
  const long = 'x'.repeat(60);
  const first = uniqueCopyName(long, [long], 60, true, 'View');
  assert.equal(first, `${'x'.repeat(53)} (copy)`);
  assert.equal(uniqueCopyName(first, [long, first], 60, true, 'View'), `${'x'.repeat(51)} (copy 2)`);
  assert.equal(uniqueCopyName('👕'.repeat(30), [], 60, true, 'View'), `${'👕'.repeat(26)} (copy)`, 'no half emoji');
});

test('a name that is still free stays as it is where a copy needs no mark', () => {
  assert.equal(uniqueCopyName('Chest (copy)', ['Sleeve'], 80, false, 'Placement'), 'Chest (copy)');
  assert.equal(uniqueCopyName('Chest', ['chest'], 80, false, 'Placement'), 'Chest (copy)');
});
