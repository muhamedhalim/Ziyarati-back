import {
  computeEarnedLines,
  cumulativeRefundDeductions,
  daysInPeriod,
  minimumTopUpCents,
  percentOfCents,
  pickTerm,
  prorateTerm,
  termValueUnits,
  type AgreementTerm,
} from './compensation-calc';

const X = '11111111-1111-4111-8111-111111111111';
const Y = '22222222-2222-4222-8222-222222222222';

const percent30: AgreementTerm = {
  scope: 'DEFAULT',
  serviceId: null,
  kind: 'PERCENT',
  valueUnits: 3000,
};
const fixedX100: AgreementTerm = {
  scope: 'SERVICE',
  serviceId: X,
  kind: 'FIXED_PER_LINE',
  valueUnits: 10000,
};

describe('termValueUnits / percentOfCents', () => {
  it('converts a decimal to hundredths and rejects invalid values', () => {
    expect(termValueUnits('PERCENT', 30)).toBe(3000);
    expect(termValueUnits('PERCENT', '12.5')).toBe(1250);
    expect(termValueUnits('FIXED_PER_LINE', '100.00')).toBe(10000);
    expect(() => termValueUnits('PERCENT', 100.01)).toThrow(RangeError);
    expect(() => termValueUnits('PERCENT', -1)).toThrow(RangeError);
  });

  it('takes a percentage half-up in integer cents', () => {
    expect(percentOfCents(20000, 3000)).toBe(6000);
    expect(percentOfCents(1, 5000)).toBe(1); // 0.5 -> 1
    expect(percentOfCents(333, 3333)).toBe(111); // 110.9889 -> 111
    expect(percentOfCents(99_999_999_999_999, 10_000)).toBe(99_999_999_999_999);
  });
});

describe('pickTerm', () => {
  it('uses the service term over the default and falls back to the default', () => {
    expect(pickTerm([percent30, fixedX100], X)).toBe(fixedX100);
    expect(pickTerm([percent30, fixedX100], Y)).toBe(percent30);
    expect(pickTerm([percent30, fixedX100], null)).toBe(percent30);
    expect(pickTerm([fixedX100], Y)).toBeNull();
  });
});

describe('computeEarnedLines', () => {
  it('S6.1: 30% default, service X fixed 100; X 300 + Y 200 earns 100 + 60 = 160', () => {
    const lines = computeEarnedLines({
      totalCents: 50000,
      lines: [
        { id: 'a', serviceId: X, priceCents: 30000 },
        { id: 'b', serviceId: Y, priceCents: 20000 },
      ],
      terms: [percent30, fixedX100],
    });
    expect(lines.map((l) => l.computedCents)).toEqual([10000, 6000]);
    expect(lines.map((l) => l.termKind)).toEqual(['FIXED_PER_LINE', 'PERCENT']);
    expect(lines.every((l) => !l.unmatched)).toBe(true);
  });

  it('S6.2: 500 visit with a 100 promotion pays 30% of 400 = 120', () => {
    const [line] = computeEarnedLines({
      totalCents: 40000,
      lines: [{ id: 'a', serviceId: Y, priceCents: 50000 }],
      terms: [percent30],
    });
    expect(line.eligibleCents).toBe(40000);
    expect(line.computedCents).toBe(12000);
  });

  it('spreads the discount over the lines proportionally (300 + 200 with 100 off)', () => {
    const lines = computeEarnedLines({
      totalCents: 40000,
      lines: [
        { id: 'a', serviceId: Y, priceCents: 30000 },
        { id: 'b', serviceId: Y, priceCents: 20000 },
      ],
      terms: [percent30],
    });
    expect(lines.map((l) => l.eligibleCents)).toEqual([24000, 16000]);
    expect(lines.map((l) => l.computedCents)).toEqual([7200, 4800]);
  });

  it('S6.7: a zero-value visit pays a fixed term per line and 0 for a percentage', () => {
    const lines = computeEarnedLines({
      totalCents: 0,
      lines: [
        { id: 'a', serviceId: X, priceCents: 0 },
        { id: 'b', serviceId: X, priceCents: 0 },
        { id: 'c', serviceId: Y, priceCents: 0 },
      ],
      terms: [percent30, fixedX100],
    });
    expect(lines.map((l) => l.computedCents)).toEqual([10000, 10000, 0]);
    expect(lines.every((l) => !l.unmatched)).toBe(true);
  });

  it('flags a line with no applicable rule as unmatched with 0', () => {
    const [line] = computeEarnedLines({
      totalCents: 10000,
      lines: [{ id: 'a', serviceId: Y, priceCents: 10000 }],
      terms: [fixedX100],
    });
    expect(line).toMatchObject({
      computedCents: 0,
      unmatched: true,
      unmatchedReason: 'NO_RULE',
      termKind: null,
    });
  });

  it('does not apply a percentage to a visit priced in another currency, but still pays a fixed term', () => {
    const lines = computeEarnedLines({
      totalCents: 10000,
      lines: [
        { id: 'a', serviceId: Y, priceCents: 5000 },
        { id: 'b', serviceId: X, priceCents: 5000 },
      ],
      terms: [percent30, fixedX100],
      valueInAgreementCurrency: false,
    });
    expect(lines[0]).toMatchObject({
      computedCents: 0,
      unmatched: true,
      unmatchedReason: 'CURRENCY_MISMATCH',
    });
    expect(lines[1].computedCents).toBe(10000);
  });

  it('returns nothing for a visit with no service line', () => {
    expect(
      computeEarnedLines({ totalCents: 100, lines: [], terms: [percent30] }),
    ).toEqual([]);
  });
});

describe('cumulativeRefundDeductions', () => {
  it('S6.3: refunding 200 of a 400 visit that earned 120 deducts 60', () => {
    expect(
      cumulativeRefundDeductions({
        earnedCents: [12000],
        deductedCents: [0],
        visitValueCents: 40000,
        refundedCents: 20000,
      }),
    ).toEqual([6000]);
  });

  it('is idempotent: with that refund already deducted a replay deducts nothing', () => {
    expect(
      cumulativeRefundDeductions({
        earnedCents: [12000],
        deductedCents: [6000],
        visitValueCents: 40000,
        refundedCents: 20000,
      }),
    ).toEqual([0]);
  });

  it('a further 200 refund deducts the exact remainder, never more than earned', () => {
    expect(
      cumulativeRefundDeductions({
        earnedCents: [12000],
        deductedCents: [6000],
        visitValueCents: 40000,
        refundedCents: 40000,
      }),
    ).toEqual([6000]);
    expect(
      cumulativeRefundDeductions({
        earnedCents: [12000],
        deductedCents: [12000],
        visitValueCents: 40000,
        refundedCents: 60000,
      }),
    ).toEqual([0]);
  });

  it('fixed and percentage lines each deduct the same share (50%)', () => {
    expect(
      cumulativeRefundDeductions({
        earnedCents: [10000, 6000],
        deductedCents: [0, 0],
        visitValueCents: 50000,
        refundedCents: 25000,
      }),
    ).toEqual([5000, 3000]);
  });

  it('three refunds of a third sum to exactly the earning (no rounding leak)', () => {
    let deducted = 0;
    for (const refunded of [10000, 20000, 30000]) {
      const [d] = cumulativeRefundDeductions({
        earnedCents: [100],
        deductedCents: [deducted],
        visitValueCents: 30000,
        refundedCents: refunded,
      });
      deducted += d;
    }
    expect(deducted).toBe(100);
  });

  it('deducts nothing for a zero-value visit or a zero refund', () => {
    expect(
      cumulativeRefundDeductions({
        earnedCents: [100],
        deductedCents: [0],
        visitValueCents: 0,
        refundedCents: 100,
      }),
    ).toEqual([0]);
    expect(
      cumulativeRefundDeductions({
        earnedCents: [100],
        deductedCents: [0],
        visitValueCents: 100,
        refundedCents: 0,
      }),
    ).toEqual([0]);
  });
});

describe('prorateTerm (OD-15)', () => {
  const v = (
    agreementId: string,
    effectiveFrom: string,
    periodicCents: number | null,
    minimumCents: number | null = null,
  ) => ({ agreementId, effectiveFrom, periodicCents, minimumCents });

  it('daysInPeriod', () => {
    expect(daysInPeriod('2026-11')).toBe(30);
    expect(daysInPeriod('2026-02')).toBe(28);
    expect(daysInPeriod('2028-02')).toBe(29);
    expect(() => daysInPeriod('2026-13')).toThrow(RangeError);
  });

  it('S6.3b: 1,000 from the 16th of a 30-day month posts 500', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('a', '2026-11-16', 100000)],
      trackingStartDate: '2026-01-01',
      kind: 'periodic',
    });
    expect(t.totalCents).toBe(50000);
    expect(t.parts[0]).toMatchObject({ coveredDays: 15, proratedCents: 50000 });
    expect(t.daysInMonth).toBe(30);
  });

  it('a 3,000 minimum prorates to 1,500 before the top-up comparison', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('a', '2026-11-16', null, 300000)],
      trackingStartDate: '2026-01-01',
      kind: 'minimum',
    });
    expect(t.totalCents).toBe(150000);
    expect(minimumTopUpCents(t.totalCents, 100000)).toBe(50000);
    expect(minimumTopUpCents(t.totalCents, 200000)).toBe(0);
  });

  it('a full month returns the amount unchanged', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('a', '2026-01-01', 123457)],
      trackingStartDate: '2026-01-01',
      kind: 'periodic',
    });
    expect(t.totalCents).toBe(123457);
    expect(t.totalCoveredDays).toBe(30);
  });

  it('each version is prorated over its own days and added (mid-month change)', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('b', '2026-11-11', 60000), v('a', '2026-01-01', 30000)],
      trackingStartDate: '2026-01-01',
      kind: 'periodic',
    });
    // v a: 10 days of 30 -> 10000; v b: 20 days of 30 -> 40000
    expect(
      t.parts.map((p) => [p.agreementId, p.coveredDays, p.proratedCents]),
    ).toEqual([
      ['a', 10, 10000],
      ['b', 20, 40000],
    ]);
    expect(t.totalCents).toBe(50000);
  });

  it('a later version without the amount ends the coverage', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('a', '2026-01-01', 30000), v('b', '2026-11-21', null)],
      trackingStartDate: '2026-01-01',
      kind: 'periodic',
    });
    expect(t.parts).toHaveLength(1);
    expect(t.parts[0].coveredDays).toBe(20);
    expect(t.totalCents).toBe(20000);
  });

  it('days before the compensation tracking start are not covered', () => {
    const t = prorateTerm({
      period: '2026-11',
      versions: [v('a', '2026-01-01', 30000)],
      trackingStartDate: '2026-11-21',
      kind: 'periodic',
    });
    expect(t.parts[0].coveredDays).toBe(10);
    expect(t.totalCents).toBe(10000);
  });

  it('a version that starts after the month, or a month entirely before tracking, covers nothing', () => {
    expect(
      prorateTerm({
        period: '2026-11',
        versions: [v('a', '2026-12-01', 30000)],
        trackingStartDate: '2026-01-01',
        kind: 'periodic',
      }).totalCents,
    ).toBe(0);
    expect(
      prorateTerm({
        period: '2026-10',
        versions: [v('a', '2026-01-01', 30000)],
        trackingStartDate: '2026-11-01',
        kind: 'periodic',
      }).totalCents,
    ).toBe(0);
  });

  it('February in a leap year', () => {
    const t = prorateTerm({
      period: '2028-02',
      versions: [v('a', '2028-02-15', 29000)],
      trackingStartDate: '2028-01-01',
      kind: 'periodic',
    });
    expect(t.daysInMonth).toBe(29);
    expect(t.parts[0].coveredDays).toBe(15);
    expect(t.totalCents).toBe(15000);
  });
});
