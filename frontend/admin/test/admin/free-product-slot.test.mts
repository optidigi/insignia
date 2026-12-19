import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BillingView } from '@insignia/contracts';
import {
  type FreeProductSlot,
  seeFreeProductSlot,
  unseenFreeProductSlot,
} from '../../src/islands/free-product-slot.ts';

const productId = 'gid://shopify/Product/111';
const billing = (
  freeProductId: string | null | undefined,
  monthlyAmount: '0.00' | '49.99' = '0.00',
  freeProductDeleted = false,
): BillingView => ({
  status: 'active',
  observedAt: null,
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed: true,
  plan: { name: monthlyAmount === '0.00' ? 'Insignia Free' : 'Insignia Standard', monthlyAmount },
  standardPrice: null,
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: null,
  freeProductId,
  freeProductDeleted,
});
type Seen = Partial<Parameters<typeof seeFreeProductSlot>[1]>;
/** One entry per render; a read keeps its last answer until the next one. */
function see(...renders: Seen[]): FreeProductSlot {
  let reads: Parameters<typeof seeFreeProductSlot>[1] = { productId, activeRevision: undefined, billing: null };
  return renders.reduce<FreeProductSlot>((slot, change) => {
    reads = { ...reads, ...change };
    const next = seeFreeProductSlot(slot, reads);
    assert.deepEqual(seeFreeProductSlot(next, reads), next, 'Seeing the same reads again changes nothing');
    return next;
  }, unseenFreeProductSlot);
}

const none = billing(null);
const standard = billing(undefined, '49.99');
const cases: [string, Seen[], Pick<FreeProductSlot, 'holder' | 'currentPlanFree' | 'publishes'>][] = [
  [
    'is unknown until Billing is read',
    [{ activeRevision: 'r1' }],
    { holder: undefined, currentPlanFree: false, publishes: 0 },
  ],
  [
    'opening a published product is no publish',
    [{ billing: none }, { activeRevision: 'r1' }],
    { holder: null, currentPlanFree: true, publishes: 0 },
  ],
  [
    'a first publish on Free makes this the Free product before Billing is read again',
    [{ activeRevision: null }, { billing: none }, { activeRevision: 'r1' }, {}],
    { holder: '111', currentPlanFree: true, publishes: 1 },
  ],
  [
    'a Billing read after the publish decides again',
    [{ activeRevision: null }, { billing: none }, { activeRevision: 'r1' }, { billing: billing('222') }],
    { holder: '222', currentPlanFree: true, publishes: 1 },
  ],
  [
    'every further publish asks for its own Billing read',
    [{ activeRevision: 'r1', billing: billing('111') }, { activeRevision: 'r2' }, { activeRevision: 'r3' }],
    { holder: '111', currentPlanFree: true, publishes: 2 },
  ],
  [
    'a Billing answer that arrives together with the publish is set aside as older',
    [
      { activeRevision: null, billing: none },
      { activeRevision: 'r1', billing: billing('222') },
    ],
    { holder: '111', currentPlanFree: true, publishes: 1 },
  ],
  [
    'a publish on a paid plan takes nothing',
    [{ activeRevision: null, billing: standard }, { activeRevision: 'r1' }],
    { holder: undefined, currentPlanFree: false, publishes: 0 },
  ],
  [
    'a pending move to Free carries the choice but is not the current plan',
    [{ activeRevision: null, billing: billing(null, '49.99') }, { activeRevision: 'r1' }],
    { holder: null, currentPlanFree: false, publishes: 0 },
  ],
  [
    'staff who cannot see the choice do not learn it from a publish',
    [{ activeRevision: null, billing: billing(undefined) }, { activeRevision: 'r1' }],
    { holder: undefined, currentPlanFree: true, publishes: 0 },
  ],
  [
    'a publish before Billing was first read takes nothing',
    [{ activeRevision: null }, { activeRevision: 'r1' }, { billing: none }],
    { holder: null, currentPlanFree: true, publishes: 0 },
  ],
  [
    'losing the live version is no publish',
    [{ activeRevision: 'r1', billing: none }, { activeRevision: null }],
    { holder: null, currentPlanFree: true, publishes: 0 },
  ],
  [
    'another product’s live version is no publish of this one',
    [
      { activeRevision: 'r1', billing: none },
      { productId: 'gid://shopify/Product/222', activeRevision: 'r9' },
    ],
    { holder: null, currentPlanFree: true, publishes: 0 },
  ],
];
for (const [name, renders, expected] of cases)
  test(`Free product slot: ${name}`, () => {
    const { holder, currentPlanFree, publishes } = see(...renders);
    assert.deepEqual({ holder, currentPlanFree, publishes }, expected);
  });

test('Free product slot: a holder deleted in Shopify is replaced by a publish', () => {
  const deleted = { activeRevision: null, billing: billing('945', '0.00', true) };
  assert.equal(see(deleted).holderDeleted, true);
  const published = see(deleted, { activeRevision: 'r1' });
  assert.equal(published.holder, '111');
  assert.equal(published.holderDeleted, false);
});
