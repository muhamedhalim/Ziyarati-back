import {
  computeCreditNoteTax,
  NOTHING_CREDITED,
  spreadCredit,
  type CreditableLine,
  type CreditNoteTax,
  planCredit,
} from './credit-allocation';
import { computeInvoiceTax, type InvoiceTax } from './invoice-tax';

const invoice = (...prices: number[]): InvoiceTax =>
  computeInvoiceTax({
    totalCents: prices.reduce((a, b) => a + b, 0),
    lines: prices.map((priceCents, i) => ({
      key: String(i),
      priceCents,
      treatment: 'STANDARD' as const,
    })),
  });

const fresh = (tax: InvoiceTax): CreditableLine[] =>
  tax.lines.map((line) => ({ line, credited: { ...NOTHING_CREDITED } }));

/** Records a credit note against the running per-line figures. */
function apply(lines: CreditableLine[], note: CreditNoteTax): void {
  for (const credit of note.lines) {
    const target = lines.find((l) => l.line.key === credit.key)!;
    target.credited = {
      grossCents: target.credited.grossCents + credit.grossCents,
      netCents: target.credited.netCents + credit.netCents,
      taxCents: target.credited.taxCents + credit.taxCents,
    };
  }
}

describe('computeCreditNoteTax', () => {
  it('mirrors the invoice when everything is credited at once', () => {
    const tax = invoice(1000, 11500);
    const note = computeCreditNoteTax(
      fresh(tax),
      tax.lines.map((l) => ({ key: l.key, grossCents: l.grossCents })),
    );
    expect(note.lines).toEqual(tax.lines);
    expect(note).toMatchObject({
      totalCents: tax.totalCents,
      taxableCents: tax.taxableCents,
      taxCents: tax.taxCents,
      payableRoundingCents: tax.payableRoundingCents,
    });
  });

  it('takes the exact remainder with the last credit of a line', () => {
    const lines = fresh(invoice(1000));
    for (const grossCents of [333, 333, 334]) {
      apply(lines, computeCreditNoteTax(lines, [{ key: '0', grossCents }]));
    }
    expect(lines[0].credited).toEqual({
      grossCents: 1000,
      netCents: 870,
      taxCents: 130,
    });
  });

  it('can leave document VAT a halala apart, while gross and taxable net exactly', () => {
    const tax = invoice(1000); // 8.70 + 1.31 - 0.01
    const lines = fresh(tax);
    const notes = [500, 500].map((grossCents) => {
      const note = computeCreditNoteTax(lines, [{ key: '0', grossCents }]);
      apply(lines, note);
      return note;
    });
    const total = (f: (n: CreditNoteTax) => number) =>
      notes.reduce((s, n) => s + f(n), 0);
    expect(total((n) => n.totalCents)).toBe(tax.totalCents);
    expect(total((n) => n.taxableCents)).toBe(tax.taxableCents);
    // Each note is 4.35 + 0.65: together 1.30 against the invoice's 1.31.
    expect(notes.map((n) => n.taxCents)).toEqual([65, 65]);
    expect(tax.taxCents).toBe(131);
  });

  it.each([
    ['more than is left', [{ key: '0', grossCents: 1001 }]],
    ['an unknown line', [{ key: 'x', grossCents: 1 }]],
    [
      'the same line twice',
      [
        { key: '0', grossCents: 1 },
        { key: '0', grossCents: 1 },
      ],
    ],
    ['a negative amount', [{ key: '0', grossCents: -1 }]],
  ])('refuses %s', (_, requests) => {
    expect(() => computeCreditNoteTax(fresh(invoice(1000)), requests)).toThrow(
      RangeError,
    );
  });

  it('refuses running figures that do not add up', () => {
    const lines = fresh(invoice(1000));
    lines[0].credited = { grossCents: 10, netCents: 1, taxCents: 1 };
    expect(() =>
      computeCreditNoteTax(lines, [{ key: '0', grossCents: 1 }]),
    ).toThrow(RangeError);
  });
});

describe('spreadCredit', () => {
  it('never gives a line more than it has left', () => {
    expect(spreadCredit(fresh(invoice(1, 1, 1)), 2)).toEqual([
      { key: '0', grossCents: 1 },
      { key: '1', grossCents: 1 },
    ]);
  });

  it('is empty once nothing is left, and refuses more than is left', () => {
    expect(spreadCredit(fresh(invoice(0)), 0)).toEqual([]);
    expect(() => spreadCredit(fresh(invoice(100)), 101)).toThrow(RangeError);
  });

  it('nets every line to zero over random partial refunds', () => {
    let state = 7;
    const next = (max: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % max;
    };
    for (let run = 0; run < 500; run += 1) {
      const tax = invoice(
        ...Array.from({ length: 1 + next(6) }, () => next(20_000)),
      );
      const lines = fresh(tax);
      let outstanding = tax.totalCents;
      while (outstanding > 0) {
        const amount = next(3) === 0 ? outstanding : 1 + next(outstanding);
        const note = computeCreditNoteTax(lines, spreadCredit(lines, amount));
        expect(note.totalCents).toBe(amount);
        expect(
          note.taxableCents + note.taxCents + note.payableRoundingCents,
        ).toBe(amount);
        apply(lines, note);
        outstanding -= amount;
      }
      for (const { line, credited } of lines) {
        expect(credited).toEqual({
          grossCents: line.grossCents,
          netCents: line.netCents,
          taxCents: line.taxCents,
        });
      }
    }
  });
});

describe('planCredit', () => {
  const line = (key: string, grossCents: number, done = 0) => ({
    line: {
      key,
      category: 'S' as const,
      rateBp: 1500,
      exemptionReason: null,
      grossCents,
      netCents: grossCents,
      taxCents: 0,
    },
    credited: { grossCents: done, netCents: done, taxCents: 0 },
  });
  const sum = (r: { grossCents: number }[]) =>
    r.reduce((s, x) => s + x.grossCents, 0);

  it('credits the named service first', () => {
    expect(
      planCredit([line('a', 1000), line('b', 3000)], 1000, [
        { key: 'a', grossCents: 1000 },
      ]),
    ).toEqual([{ key: 'a', grossCents: 1000 }]);
  });

  it('spreads what a named line cannot hold over the rest', () => {
    // The line's VAT figures carry less than its price (a visit-level discount).
    const plan = planCredit([line('a', 900), line('b', 1800)], 1000, [
      { key: 'a', grossCents: 1000 },
    ]);
    expect(plan).toEqual([
      { key: 'a', grossCents: 900 },
      { key: 'b', grossCents: 100 },
    ]);
  });

  it('spreads an amount that names nothing, never past what is left', () => {
    const lines = [line('a', 1000, 1000), line('b', 3000, 500)];
    expect(planCredit(lines, 9999)).toEqual([{ key: 'b', grossCents: 2500 }]);
    expect(planCredit(lines, 700)).toEqual([{ key: 'b', grossCents: 700 }]);
  });

  it('credits the whole of what is left when no amount is given, and nothing twice', () => {
    expect(sum(planCredit([line('a', 1000, 250), line('b', 500)], null))).toBe(
      1250,
    );
    expect(planCredit([line('a', 1000, 1000)], null)).toEqual([]);
  });
});
