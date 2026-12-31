import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDashboard } from '../src/data/dashboard.ts';
import type { OtherChange } from '../src/data/types.ts';
import { changeUrl, readAudience, readChange, readEndDate, readReason } from '../src/lib/change.ts';
import { twoMonthsAhead } from '../src/lib/give.ts';
import { systemProblems } from '../src/lib/system.ts';
import { createSampleSource } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const read = (query: string) => readChange(new URLSearchParams(query));

test('a change survives its own address, and anything else is refused', () => {
  const changes: OtherChange[] = [
    { action: 'feature', storeId: 'a b', feature: 'm5.logo-later', to: 'off', until: null },
    { action: 'products', storeId: 's1', to: 5, until: null },
    { action: 'products', storeId: 's1', to: 'unlimited', until: null },
    { action: 'test-store', storeId: 's1', to: 'off' },
    { action: 'statistics', storeId: 's1', to: 'off', erase: false },
    { action: 'retry', problemId: 'p1' },
    { action: 'asked', problemId: 'connection:s 1', to: 'again' },
  ];
  for (const change of changes) assert.deepEqual(read(changeUrl(change).split('?')[1] ?? ''), change);
  for (const query of [
    '',
    'action=feature&store=s1&feature=prices&to=off',
    'action=feature&store=s1&feature=m5.logo-later&to=on',
    'action=feature&feature=m5.logo-later&to=off',
    'action=products&store=s1&to=0',
    'action=products&store=s1&to=1001',
    'action=products&store=s1&to=5e2',
    'action=audience&feature=m5.copy-setup&to=everyone',
    'action=handled',
    'action=asked&problem=p1',
    'action=asked&problem=p1&to=on',
  ])
    assert.equal(read(query), null, query);
});

test('a share is a whole number from 1 to 99', () => {
  const audience = (query: string) => readAudience(new URLSearchParams(query));
  assert.deepEqual(['to=plan&share=10', 'to=share&share=1', 'to=share&share=99'].map(audience), ['plan', 1, 99]);
  for (const query of [
    '',
    'to=nobody',
    'to=10',
    'to=share',
    ...['0', '100', '2.5', '1e1', '-5', ' 7'].map((n) => `to=share&share=${n}`),
  ])
    assert.equal(audience(query), null, query);
});

test('an end date is a real day after now and includes that day', () => {
  assert.equal(readEndDate('', now), null);
  assert.equal(readEndDate('2026-12-29', now), '2026-12-29T21:59:59.999Z');
  for (const value of ['2026-12-27', '2027-02-30', '29-12-2026', '2031-01-01', 'soon'])
    assert.equal(readEndDate(value, now), 'invalid', value);
});

test('a reason is needed and stays short', () => {
  assert.equal(readReason('  asked \n by email '), 'asked by email');
  for (const value of [null, '', ' x ', 'x'.repeat(201)]) assert.equal(readReason(value), null);
});

test('only what other screens do not list yet counts as a problem of the system', async () => {
  const count = async (sample: 'busy' | 'quiet' | 'stopped') => {
    const data = createDashboard(
      createSampleSource(sample, () => now),
      'live',
    );
    return systemProblems(await data.system(), now).map(({ name }) => name);
  };
  assert.deepEqual(await count('busy'), []);
  assert.deepEqual(await count('quiet'), []);
  assert.deepEqual(await count('stopped'), ['Work in the background', 'Messages from Shopify', 'Backup']);
});

test('the proposed end is two months later, also where that month is shorter', () => {
  const proposed = (day: string) => twoMonthsAhead(new Date(`${day}T12:00:00Z`));
  assert.deepEqual(['2026-12-31', '2027-01-15', '2027-06-30'].map(proposed), [
    '2027-02-28',
    '2027-03-15',
    '2027-08-30',
  ]);
});
