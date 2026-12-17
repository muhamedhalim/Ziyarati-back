import { AppError, ErrorCode } from '../../common/errors';
import { cashPositionOf } from './cash-position';
import { resolveVarianceLines } from './cash-shift-variance';

const resolve = (
  differenceCents: number,
  reasons?: Array<{ amount: string; reason: string }>,
  note: string | null = null,
) =>
  resolveVarianceLines({
    expectedCents: 100_000,
    differenceCents,
    reasons,
    note,
  });
const failure = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a refusal');
};

describe('cashPositionOf', () => {
  it('expected = opening + cash in - cash out, negative included', () => {
    expect(cashPositionOf(50_000, 120_000, 30_000).expectedCents).toBe(140_000);
    expect(cashPositionOf(0, 0, 0).expectedCents).toBe(0);
    expect(cashPositionOf(100, 0, 250).expectedCents).toBe(-150);
  });
});

describe('resolveVarianceLines', () => {
  it('a balanced count has nothing to explain, note or not', () => {
    expect(resolve(0)).toEqual([]);
    expect(resolve(0, [], 'all good')).toEqual([]);
  });

  it('reasons add up to a shortage or a surplus exactly, in cents', () => {
    const lines = [
      { amount: '0.10', reason: ' first ' },
      { amount: '0.20', reason: 'second' },
    ];
    const want = [
      { amountCents: 10, reason: 'first' },
      { amountCents: 20, reason: 'second' },
    ];
    expect(resolve(-30, lines)).toEqual(want);
    expect(resolve(30, lines)).toEqual(want);
  });

  it('a note alone explains the whole variance', () => {
    expect(resolve(-5_000, undefined, 'short 50')).toEqual([
      { amountCents: 5_000, reason: 'short 50' },
    ]);
  });

  it('a caller that itemises never has its note turned into a reason', () => {
    expect(failure(() => resolve(-5_000, [], 'have a nice day')).code).toBe(
      ErrorCode.REASON_REQUIRED,
    );
  });

  it('a variance with no explanation is REASON_REQUIRED with the server figures', () => {
    for (const note of [null, 'ab']) {
      const e = failure(() => resolve(-5_000, undefined, note));
      expect(e.code).toBe(ErrorCode.REASON_REQUIRED);
      expect(e.publicContext).toEqual({ expected: 1000, difference: -50 });
    }
    expect(
      failure(() => resolve(-100, [{ amount: '1', reason: '   ' }])).code,
    ).toBe(ErrorCode.REASON_REQUIRED);
  });

  it('too little, too much, or reasons for a balanced count are refused', () => {
    for (const [difference, amount] of [
      [-5_000, '49.99'],
      [-5_000, '50.01'],
      [0, '1'],
    ] as const) {
      const e = failure(() => resolve(difference, [{ amount, reason: 'why' }]));
      expect(e.code).toBe(ErrorCode.CASH_SHIFT_REASONS_MISMATCH);
      expect(e.publicContext).toMatchObject({ explained: Number(amount) });
    }
  });
});
