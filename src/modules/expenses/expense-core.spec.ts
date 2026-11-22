import { AppError, ErrorCode } from '../../common/errors';
import {
  deriveExpensePaymentStatus,
  planAllocation,
  planReversalAllocation,
} from './expense-core';

const B1 = '11111111-1111-4111-8111-111111111111';
const B2 = '22222222-2222-4222-8222-222222222222';
const B3 = '33333333-3333-4333-8333-333333333333';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as AppError).code;
  }
  return undefined;
};

describe('planAllocation (FR-012, FR-085)', () => {
  it('one branch takes the whole amount as a BRANCH expense', () => {
    expect(planAllocation(100_000, { branchId: B1 })).toEqual({
      mode: 'BRANCH',
      branchId: B1,
      rows: [{ branchId: B1, amountCents: 100_000 }],
    });
  });

  it('a shared 900 at 50/30/20 allocates 450 / 270 / 180 (quickstart S4.2)', () => {
    const plan = planAllocation(90_000, {
      allocations: [
        { branchId: B1, percent: 50 },
        { branchId: B2, percent: 30 },
        { branchId: B3, percent: 20 },
      ],
    });
    expect(plan.mode).toBe('SHARED');
    expect(plan.branchId).toBeNull();
    expect(plan.rows.map((r) => r.amountCents)).toEqual([45_000, 27_000, 18_000]);
  });

  it('percentages that do not divide evenly still add up to the cent (remainder to the largest share)', () => {
    const plan = planAllocation(10_000, {
      allocations: [
        { branchId: B1, percent: 33.34 },
        { branchId: B2, percent: 33.33 },
        { branchId: B3, percent: 33.33 },
      ],
    });
    expect(plan.rows.reduce((s, r) => s + r.amountCents, 0)).toBe(10_000);
    expect(plan.rows.map((r) => r.amountCents)).toEqual([3_334, 3_333, 3_333]);
  });

  it('exact amounts must sum to the expense', () => {
    const ok = planAllocation(10_000, {
      allocations: [
        { branchId: B1, amount: '60.00' },
        { branchId: B2, amount: '40.00' },
      ],
    });
    expect(ok.rows.map((r) => r.amountCents)).toEqual([6_000, 4_000]);
    expect(
      code(() =>
        planAllocation(10_000, {
          allocations: [
            { branchId: B1, amount: '60.00' },
            { branchId: B2, amount: '39.99' },
          ],
        }),
      ),
    ).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
  });

  it('percentages must add up to exactly 100', () => {
    expect(
      code(() =>
        planAllocation(10_000, {
          allocations: [
            { branchId: B1, percent: 50 },
            { branchId: B2, percent: 49.99 },
          ],
        }),
      ),
    ).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
  });

  it('refuses a mix of percent and amount, a repeated branch, and branchId together with allocations', () => {
    const bad = [
      { allocations: [{ branchId: B1, percent: 50 }, { branchId: B2, amount: '50.00' }] },
      { allocations: [{ branchId: B1, percent: 50 }, { branchId: B1, percent: 50 }] },
      { branchId: B1, allocations: [{ branchId: B2, percent: 100 }] },
      {},
    ];
    for (const request of bad) {
      expect(code(() => planAllocation(10_000, request))).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
    }
  });

  it('a single allocation row is a BRANCH expense', () => {
    const plan = planAllocation(10_000, { allocations: [{ branchId: B2, percent: 100 }] });
    expect(plan).toEqual({
      mode: 'BRANCH',
      branchId: B2,
      rows: [{ branchId: B2, amountCents: 10_000 }],
    });
  });

  it('refuses a zero or fractional total', () => {
    expect(code(() => planAllocation(0, { branchId: B1 }))).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
    expect(code(() => planAllocation(10.5, { branchId: B1 }))).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
  });
});

describe('planReversalAllocation', () => {
  const original = [
    { branchId: B1, amountCents: 45_000 },
    { branchId: B2, amountCents: 27_000 },
    { branchId: null, amountCents: 18_000 },
  ];

  it('a full reversal mirrors every share, negative', () => {
    expect(planReversalAllocation(90_000, original)).toEqual([
      { branchId: B1, amountCents: -45_000 },
      { branchId: B2, amountCents: -27_000 },
      { branchId: null, amountCents: -18_000 },
    ]);
  });

  it('a partial reversal is pro rata and still adds up exactly', () => {
    const rows = planReversalAllocation(10_001, original);
    expect(rows.reduce((s, r) => s + r.amountCents, 0)).toBe(-10_001);
    expect(rows.every((r) => r.amountCents <= 0)).toBe(true);
  });
});

describe('deriveExpensePaymentStatus', () => {
  it('is derived from paid vs amount, never set directly (FR-013)', () => {
    expect(deriveExpensePaymentStatus(0, 100_000)).toBe('UNPAID');
    expect(deriveExpensePaymentStatus(40_000, 100_000)).toBe('PARTIALLY_PAID');
    expect(deriveExpensePaymentStatus(100_000, 100_000)).toBe('PAID');
  });
});
