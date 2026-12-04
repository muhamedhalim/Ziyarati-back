import {
  classifyLine,
  computeInvoiceTax,
  netFromGrossCents,
  vatOnNetCents,
  type TaxableLineInput,
  type TaxBuyer,
} from './invoice-tax';

const citizen: TaxBuyer = {
  name: 'مريض',
  identityType: 'NATIONAL_ID',
  identityNumber: '1012345678',
};

const standard = (key: string, priceCents: number): TaxableLineInput => ({
  key,
  priceCents,
  treatment: 'STANDARD',
});
const healthcare = (key: string, priceCents: number): TaxableLineInput => ({
  key,
  priceCents,
  treatment: 'ZERO_HEALTHCARE_CITIZEN',
});

/** Repeatable pseudo-random integers, so a failure can be replayed. */
function random(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % max;
  };
}

describe('VAT rounding', () => {
  it.each([
    // gross, net, VAT (inclusive 15 %)
    [11500, 10000, 1500],
    [10000, 8696, 1304],
    [1000, 870, 130],
    [100, 87, 13],
    [1, 1, 0],
    [0, 0, 0],
    [999_999_999_999, 869_565_217_390, 130_434_782_609],
  ])('splits %i into %i + %i', (gross, net, vat) => {
    expect(netFromGrossCents(gross, 1500)).toBe(net);
    expect(gross - net).toBe(vat);
  });

  it('rounds VAT on a taxable amount half up', () => {
    expect(vatOnNetCents(870, 1500)).toBe(131); // 130.5
    expect(vatOnNetCents(10000, 500)).toBe(500);
    expect(vatOnNetCents(12345, 0)).toBe(0);
  });
});

describe('classifyLine', () => {
  it('zero-rates healthcare for a named Saudi citizen only', () => {
    expect(classifyLine('ZERO_HEALTHCARE_CITIZEN', citizen)).toEqual({
      category: 'Z',
      rateBp: 0,
      exemptionReason: 'VATEX-SA-HEA',
    });
  });

  it.each<[string, TaxBuyer | null]>([
    ['no buyer', null],
    ['no name', { ...citizen, name: '  ' }],
    ['an iqama holder', { ...citizen, identityType: 'IQAMA' }],
    ['a passport holder', { ...citizen, identityType: 'PASSPORT' }],
    ['a missing number', { ...citizen, identityNumber: null }],
    ['an iqama-shaped number', { ...citizen, identityNumber: '2012345678' }],
  ])('charges 15 %% for %s', (_, buyer) => {
    expect(classifyLine('ZERO_HEALTHCARE_CITIZEN', buyer)).toMatchObject({
      category: 'S',
      rateBp: 1500,
      exemptionReason: null,
    });
  });

  it('keeps a standard service standard for a citizen', () => {
    expect(classifyLine('STANDARD', citizen).rateBp).toBe(1500);
  });

  it('refuses a treatment it does not know rather than guessing', () => {
    expect(() => classifyLine('EXEMPT' as never, citizen)).toThrow(RangeError);
  });
});

describe('computeInvoiceTax', () => {
  it('takes VAT out of a price without changing the total', () => {
    expect(
      computeInvoiceTax({ totalCents: 11500, lines: [standard('a', 11500)] }),
    ).toMatchObject({
      taxableCents: 10000,
      taxCents: 1500,
      payableRoundingCents: 0,
      totalCents: 11500,
      buyerIdentityRequired: false,
    });
  });

  it('balances an unrepresentable 10.00 through the payable rounding', () => {
    const tax = computeInvoiceTax({
      totalCents: 1000,
      lines: [standard('a', 1000)],
    });
    expect(tax).toMatchObject({
      taxableCents: 870,
      taxCents: 131,
      payableRoundingCents: -1,
    });
    expect(tax.breakdown[0].lineTaxCents).toBe(130);
  });

  it('computes the category VAT on the taxable total, not as a sum of line VATs', () => {
    const tax = computeInvoiceTax({
      totalCents: 300,
      lines: [standard('a', 100), standard('b', 100), standard('c', 100)],
    });
    expect(tax.breakdown[0]).toMatchObject({
      taxableCents: 261,
      taxCents: 39,
      lineTaxCents: 39,
    });
    expect(tax.payableRoundingCents).toBe(0);
  });

  it('separates zero-rated from standard lines and asks for the buyer identity', () => {
    const tax = computeInvoiceTax({
      totalCents: 31500,
      lines: [healthcare('a', 20000), standard('b', 11500)],
      buyer: citizen,
    });
    expect(tax.breakdown).toEqual([
      expect.objectContaining({
        category: 'Z',
        taxableCents: 20000,
        taxCents: 0,
      }),
      expect.objectContaining({
        category: 'S',
        taxableCents: 10000,
        taxCents: 1500,
      }),
    ]);
    expect(tax.buyerIdentityRequired).toBe(true);
  });

  it.each([
    ['a discounted total', 9000, [6000, 4000], [5400, 3600]],
    ['a raised total', 12000, [6000, 4000], [7200, 4800]],
    ['unpriced lines', 500, [0, 0], [500, 0]],
  ])('spreads %s over the lines', (_, totalCents, prices, grosses) => {
    const tax = computeInvoiceTax({
      totalCents,
      lines: prices.map((p, i) => standard(String(i), p)),
    });
    expect(tax.lines.map((l) => l.grossCents)).toEqual(grosses);
  });

  it('reports zeros for a zero total, with or without lines', () => {
    for (const lines of [[], [standard('a', 5000)]]) {
      expect(computeInvoiceTax({ totalCents: 0, lines })).toMatchObject({
        taxableCents: 0,
        taxCents: 0,
        payableRoundingCents: 0,
      });
    }
  });

  it.each([
    ['an amount without lines', 100, []],
    ['a negative total', -1, [standard('a', 1)]],
    ['a fraction of a halala', 100.5, [standard('a', 1)]],
    ['a negative price', 100, [standard('a', -1)]],
  ])('refuses %s', (_, totalCents, lines) => {
    expect(() => computeInvoiceTax({ totalCents, lines })).toThrow(RangeError);
  });

  it('holds its invariants over random invoices', () => {
    const next = random(20261203);
    for (let run = 0; run < 3000; run += 1) {
      const lines = Array.from({ length: 1 + next(12) }, (_, i) =>
        (next(3) === 0 ? healthcare : standard)(String(i), next(500_000)),
      );
      const totalCents = next(2_000_000);
      const tax = computeInvoiceTax({
        totalCents,
        lines,
        buyer: next(2) === 0 ? citizen : null,
      });
      const sum = (f: (l: (typeof tax.lines)[number]) => number) =>
        tax.lines.reduce((s, l) => s + f(l), 0);

      expect(sum((l) => l.grossCents)).toBe(totalCents);
      expect(sum((l) => l.netCents)).toBe(tax.taxableCents);
      expect(tax.taxableCents + tax.taxCents + tax.payableRoundingCents).toBe(
        totalCents,
      );
      for (const l of tax.lines) {
        expect(l.netCents + l.taxCents).toBe(l.grossCents);
        expect(Math.min(l.netCents, l.taxCents)).toBeGreaterThanOrEqual(0);
      }
      // Rounding never exceeds half a halala per line, plus one per category.
      expect(Math.abs(tax.payableRoundingCents)).toBeLessThanOrEqual(
        Math.ceil(tax.lines.length / 2) + tax.breakdown.length,
      );
    }
  });
});
