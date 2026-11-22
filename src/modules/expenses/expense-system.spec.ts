import { attributePayoutFee } from './expense-system';

const B1 = '11111111-1111-4111-8111-111111111111';
const B2 = '22222222-2222-4222-8222-222222222222';

const sum = (rows: Array<{ amountCents: number }>) => rows.reduce((s, r) => s + r.amountCents, 0);

describe('attributePayoutFee (FR-016, T13)', () => {
  it('a branch gets the fees recorded on its payments; the remainder is unattributed', () => {
    const rows = attributePayoutFee(1_500, [
      { branchId: B1, feeCents: 600 },
      { branchId: B2, feeCents: 300 },
    ]);
    expect(rows).toEqual([
      { branchId: B1, amountCents: 600 },
      { branchId: B2, amountCents: 300 },
      { branchId: null, amountCents: 600 },
    ]);
    expect(sum(rows)).toBe(1_500);
  });

  it('payments with no branch are unattributed too', () => {
    const rows = attributePayoutFee(1_000, [
      { branchId: B1, feeCents: 400 },
      { branchId: null, feeCents: 600 },
    ]);
    expect(rows).toEqual([
      { branchId: B1, amountCents: 400 },
      { branchId: null, amountCents: 600 },
    ]);
  });

  it('no recorded fees at all: the whole fee is unattributed', () => {
    expect(attributePayoutFee(1_500, [])).toEqual([{ branchId: null, amountCents: 1_500 }]);
    expect(attributePayoutFee(1_500, [{ branchId: B1, feeCents: 0 }])).toEqual([
      { branchId: null, amountCents: 1_500 },
    ]);
  });

  it('recorded fees that overshoot the payout fee are scaled down and still add up exactly', () => {
    const rows = attributePayoutFee(1_000, [
      { branchId: B1, feeCents: 900 },
      { branchId: B2, feeCents: 300 },
    ]);
    expect(sum(rows)).toBe(1_000);
    expect(rows.every((r) => r.amountCents > 0)).toBe(true);
    expect(rows.map((r) => r.branchId)).toEqual([B1, B2]);
  });

  it('fees that match exactly leave no unattributed row', () => {
    expect(
      attributePayoutFee(900, [
        { branchId: B2, feeCents: 300 },
        { branchId: B1, feeCents: 600 },
      ]),
    ).toEqual([
      { branchId: B1, amountCents: 600 },
      { branchId: B2, amountCents: 300 },
    ]);
  });
});
