import { lineNetCents, planRefund } from './invoice-refund-math';

const line = (invoiceItemId: string, amountCents: number) => ({
  invoiceItemId,
  amountCents,
});
const source = (paymentId: string, availableCents: number) => ({
  paymentId,
  availableCents,
});

describe('lineNetCents', () => {
  it('is the line price when the lines add up to the invoice total', () => {
    expect(lineNetCents([10000, 20000], 30000)).toEqual([10000, 20000]);
  });

  it('shares a lower invoice total over the lines and still sums to it exactly', () => {
    const net = lineNetCents([10000, 10000, 10000], 25000);
    expect(net.reduce((a, b) => a + b, 0)).toBe(25000);
    expect(net).toEqual([8334, 8333, 8333]);
  });

  it('has nothing to share without lines', () => {
    expect(lineNetCents([], 5000)).toEqual([]);
  });
});

describe('planRefund', () => {
  it('returns exactly what the selected lines are worth from one payment', () => {
    const plan = planRefund([line('a', 10000)], [source('p1', 30000)]);
    expect(plan).toMatchObject({ totalCents: 10000, capped: false });
    expect(plan.legs).toEqual([
      { paymentId: 'p1', amountCents: 10000, lines: [line('a', 10000)] },
    ]);
  });

  it('splits across instalments in the given order, keeping each line traceable', () => {
    const plan = planRefund(
      [line('a', 10000), line('b', 20000)],
      [source('p1', 15000), source('p2', 15000)],
    );
    expect(plan.totalCents).toBe(30000);
    expect(plan.legs).toEqual([
      {
        paymentId: 'p1',
        amountCents: 15000,
        lines: [line('a', 10000), line('b', 5000)],
      },
      { paymentId: 'p2', amountCents: 15000, lines: [line('b', 15000)] },
    ]);
  });

  it('never returns more than the payments hold, covering lines in order', () => {
    const plan = planRefund(
      [line('a', 10000), line('b', 20000), line('c', 5000)],
      [source('p1', 15000)],
    );
    expect(plan).toMatchObject({
      totalCents: 15000,
      selectedCents: 35000,
      capped: true,
    });
    expect(plan.lines).toEqual([
      line('a', 10000),
      line('b', 5000),
      line('c', 0),
    ]);
    expect(plan.legs[0].lines).toEqual([line('a', 10000), line('b', 5000)]);
  });

  it('skips exhausted payments and plans nothing when none holds money', () => {
    const plan = planRefund(
      [line('a', 100)],
      [source('p1', 0), source('p2', 100)],
    );
    expect(plan.legs.map((l) => l.paymentId)).toEqual(['p2']);
    expect(planRefund([line('a', 100)], [source('p1', 0)]).legs).toEqual([]);
  });
});
