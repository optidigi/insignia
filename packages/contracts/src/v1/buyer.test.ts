import { describe, expect, it } from 'vitest';
import {
  BuyerDesignRestorationSchema,
  BuyerDesignResultSchema,
  BuyerDesignSchema,
  BuyerDesiredSchema,
  BuyerProposalRequestSchema,
  BuyerRenewalSchema,
  buyerCartCapacityViolation,
  isBuyerCartCapacityIssue,
} from './buyer.js';
import { type BuyerCartCapacity, buyerCartCapacityExceeded, releaseCartCapacity } from './buyer-cart-capacity.js';

const group = (variants: { variantId: string; quantity: number }[]) => ({
  productId: '111',
  configRevisionId: 'revision',
  revisionContentHash: 'a'.repeat(64),
  design: {
    placements: [
      { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: 'later' } },
    ],
    options: [],
  },
  variants,
});
const variants = (count: number, quantity = 1) =>
  Array.from({ length: count }, (_, index) => ({ variantId: String(index + 1), quantity }));
const desired = (groups: unknown[], ordinaryLineCount = 0) => ({
  country: 'US',
  marketId: '42',
  groups,
  capacity: { ordinaryLineCount, inputBytes: 100 },
});
const capability = 'synthetic.signature';
const idempotencyKey = '11111111-1111-4111-8111-111111111111';

describe('cart capacity of one signed set (#335)', () => {
  it('admits exactly 64 variant entries of 500,000 garments each, across all groups', () => {
    expect(BuyerDesiredSchema.safeParse(desired([group(variants(32, 500_000)), group(variants(32))])).success).toBe(
      true,
    );
    expect(BuyerDesiredSchema.safeParse(desired([group(variants(64, 500_000))])).success).toBe(true);
  });

  it('marks more than 64 variant entries or 500,000 garments in one as a capacity issue', () => {
    for (const groups of [
      [group(variants(32)), group(variants(33))],
      [group(variants(65))],
      Array.from({ length: 65 }, () => group(variants(1))),
      [group(variants(1, 500_001))],
      [group(variants(1)), group(variants(1, 500_001))],
    ]) {
      for (const parsed of [
        BuyerDesiredSchema.safeParse(desired(groups)),
        BuyerProposalRequestSchema.safeParse({ ...desired(groups), capability }),
        BuyerRenewalSchema.safeParse({ ...desired(groups), capability, idempotencyKey }),
      ]) {
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.some(isBuyerCartCapacityIssue)).toBe(true);
      }
    }
  });

  it('keeps malformed requests distinct from capacity', () => {
    const parsed = BuyerDesiredSchema.safeParse(desired([group([{ variantId: '1', quantity: '1' }] as never)]));
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some(isBuyerCartCapacityIssue)).toBe(false);
  });

  it('follows what the release takes', () => {
    const [earlier, now] = [releaseCartCapacity(32), releaseCartCapacity(64)];
    const check = (capacity: BuyerCartCapacity, counts: [number, number?][], ordinary?: number) =>
      buyerCartCapacityExceeded(
        capacity,
        counts.map(([count, quantity]) => ({ variants: variants(count, quantity) })),
        ordinary,
      );
    for (const capacity of [earlier, now]) {
      const max = capacity.variants;
      expect(check(capacity, [[max]])).toBeUndefined();
      expect(check(capacity, [[max - 1], [2]])).toBe('SIGNED_SET');
      expect(check(capacity, [[1, capacity.quantity]])).toBeUndefined();
      expect(check(capacity, [[1, capacity.quantity + 1]])).toBe('SIGNED_SET');
      expect(check(capacity, [[10]], 190)).toBeUndefined();
      expect(check(capacity, [[11]], 190)).toBe('CART_LINES');
    }
    expect(check(earlier, [[2, 5000]])).toBeUndefined();
    expect(
      check(earlier, [
        [1, 5000],
        [1, 5001],
      ]),
    ).toBe('SIGNED_SET');
    expect(check(now, [[2, 500_000]])).toBeUndefined();
  });

  it('answers capacity only when every issue is the capacity or a bound it implies', () => {
    const violation = (body: unknown) => {
      const parsed = BuyerDesiredSchema.safeParse(body);
      expect(parsed.success).toBe(false);
      return buyerCartCapacityViolation(parsed.error?.issues ?? []);
    };
    expect(violation(desired([group(variants(32)), group(variants(65))]))).toBe('SIGNED_SET');
    expect(violation(desired([group(variants(65))]))).toBe('SIGNED_SET');
    expect(violation(desired(Array.from({ length: 65 }, () => group(variants(1)))))).toBe('SIGNED_SET');
    expect(violation(desired([group(variants(11))], 190))).toBe('CART_LINES');
    expect(violation(desired([group(variants(1))], 201))).toBe('CART_LINES');
    expect(violation({ ...desired([group(variants(65))]), country: 'us' })).toBeUndefined();
    expect(violation({ ...desired([group(variants(1, 500_001))]), marketId: 'x' })).toBeUndefined();
    expect(violation(desired([group([{ variantId: '', quantity: 1 }])]))).toBeUndefined();
    const defective = { variantId: '', quantity: 1 };
    expect(violation(desired([group([...variants(64), defective])]))).toBeUndefined();
    expect(
      violation(desired([...Array.from({ length: 64 }, () => group(variants(1))), group([defective])])),
    ).toBeUndefined();
  });
});

describe('saved drafts before quantities (#366)', () => {
  it('stores a design that has artwork and a placement but no sizes or colours yet', () => {
    expect(BuyerDesignSchema.safeParse({ capability, expectedVersion: 0, group: group([]) }).success).toBe(true);
    const saved = { id: idempotencyKey, version: 1, value: group([]) };
    expect(BuyerDesignResultSchema.safeParse(saved).success).toBe(true);
    expect(
      BuyerDesignRestorationSchema.safeParse({
        ...saved,
        expiresAt: '2026-11-12T12:00:00.000Z',
        compatibility: 'current',
        retained: null,
      }).success,
    ).toBe(true);
  });

  it('keeps a draft bounded and its quantities positive', () => {
    expect(BuyerDesignSchema.safeParse({ capability, expectedVersion: 0, group: group(variants(65)) }).success).toBe(
      false,
    );
    expect(
      BuyerDesignSchema.safeParse({ capability, expectedVersion: 0, group: group([{ variantId: '1', quantity: 0 }]) })
        .success,
    ).toBe(false);
    const placementless = { ...group([]), design: { placements: [], options: [] } };
    expect(BuyerDesignSchema.safeParse({ capability, expectedVersion: 0, group: placementless }).success).toBe(false);
  });

  it('still requires at least one size or colour with a quantity for quotes and renewal', () => {
    expect(BuyerProposalRequestSchema.safeParse({ ...desired([group([])]), capability }).success).toBe(false);
    expect(BuyerRenewalSchema.safeParse({ ...desired([group([])]), capability, idempotencyKey }).success).toBe(false);
  });
});
