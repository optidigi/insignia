import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PhotoLoad, type PhotoLoads, photoLoadReducer } from '../../src/placement/placement-photo-load.mts';

const url = 'https://cdn.shopify.com/red.jpg';
const cases: [string, PhotoLoad['status'][], PhotoLoad][] = [
  ['a first load', ['ready'], { status: 'ready', retries: 0 }],
  ['a failed load', ['failed'], { status: 'failed', retries: 0 }],
  ['a retry requests the image again', ['failed', 'retrying'], { status: 'retrying', retries: 1 }],
  ['a retry that loads keeps its image', ['failed', 'retrying', 'ready'], { status: 'ready', retries: 1 }],
  [
    'a retry that fails can be tried again',
    ['failed', 'retrying', 'failed', 'retrying'],
    { status: 'retrying', retries: 2 },
  ],
  ['an image that loaded can fail later', ['ready', 'failed'], { status: 'failed', retries: 0 }],
];
for (const [name, types, expected] of cases)
  test(`photo load: ${name}`, () => {
    const other = { status: 'ready', retries: 0 } as const;
    const loads = types.reduce<PhotoLoads>((current, type) => photoLoadReducer(current, { type, url }), { other });
    assert.deepEqual(loads, { other, [url]: expected });
  });

test('photo load: the same status again changes nothing', () => {
  for (const type of ['ready', 'failed'] as const) {
    const loads = photoLoadReducer({}, { type, url });
    assert.equal(photoLoadReducer(loads, { type, url }), loads);
  }
});
