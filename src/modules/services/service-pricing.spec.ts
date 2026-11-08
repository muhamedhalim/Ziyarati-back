import {
  effectivePriceSql,
  promotionState,
  promotionView,
  resolveEffectivePrice,
  sumMoney,
} from './service-pricing';

const START = new Date('2026-11-10T06:00:00.000Z'); // 09:00 Riyadh
const END = new Date('2026-11-12T21:00:00.000Z'); // 13th 00:00 Riyadh

const withOffer = {
  base_price: '500.00',
  promo_price: '400.00',
  promo_starts_at: START,
  promo_ends_at: END,
};

const at = (iso: string) => new Date(iso);

describe('service-pricing — original vs effective price', () => {
  it('a service with only an original price is charged that price', () => {
    const r = resolveEffectivePrice(
      { base_price: '500.00' },
      at('2026-11-11T00:00:00Z'),
    );
    expect(r).toEqual({
      originalPrice: 500,
      effectivePrice: 500,
      promotionApplied: false,
    });
    expect(promotionView({ base_price: '500.00' })).toBeNull();
  });

  it('before the window starts the offer is SCHEDULED and the original price applies', () => {
    const t = new Date(START.getTime() - 1);
    expect(promotionState(withOffer, t)).toBe('SCHEDULED');
    expect(resolveEffectivePrice(withOffer, t).effectivePrice).toBe(500);
  });

  it('activates exactly at the start instant (inclusive)', () => {
    expect(promotionState(withOffer, START)).toBe('ACTIVE');
    expect(resolveEffectivePrice(withOffer, START)).toEqual({
      originalPrice: 500,
      effectivePrice: 400,
      promotionApplied: true,
    });
  });

  it('expires exactly at the end instant (exclusive) and reverts to the original price', () => {
    expect(promotionState(withOffer, new Date(END.getTime() - 1))).toBe(
      'ACTIVE',
    );
    expect(promotionState(withOffer, END)).toBe('EXPIRED');
    expect(resolveEffectivePrice(withOffer, END).effectivePrice).toBe(500);
  });

  it('a late or missing boundary job cannot keep an expired offer alive: price is derived from the clock', () => {
    // Nothing about the row says "processed"; hours after the end the offer is still off.
    const hoursLate = new Date(END.getTime() + 6 * 3_600_000);
    expect(
      resolveEffectivePrice(
        { ...withOffer, promo_ended_processed_at: null } as never,
        hoursLate,
      ).effectivePrice,
    ).toBe(500);
    // …and the stored original price itself is untouched.
    expect(withOffer.base_price).toBe('500.00');
  });

  it('never applies an offer on top of a branch price (D3)', () => {
    const r = resolveEffectivePrice(withOffer, START, '450.00');
    expect(r).toEqual({
      originalPrice: 450,
      effectivePrice: 450,
      promotionApplied: false,
    });
  });

  it('ignores an inconsistent offer (not below the original, or not positive)', () => {
    expect(
      resolveEffectivePrice({ ...withOffer, promo_price: '500.00' }, START)
        .effectivePrice,
    ).toBe(500);
    expect(
      resolveEffectivePrice({ ...withOffer, promo_price: '0' }, START)
        .effectivePrice,
    ).toBe(500);
  });

  it('accepts ISO strings for the window (as raw SQL rows return them)', () => {
    const row = {
      ...withOffer,
      promo_starts_at: START.toISOString(),
      promo_ends_at: END.toISOString(),
    };
    expect(promotionView(row, START)).toEqual({
      price: 400,
      startsAt: START.toISOString(),
      endsAt: END.toISOString(),
      state: 'ACTIVE',
    });
  });

  it('SQL twin uses the same inclusive-start / exclusive-end rule', () => {
    const sql = effectivePriceSql('s', '$1');
    expect(sql).toContain('s."promo_starts_at" <= $1');
    expect(sql).toContain('s."promo_ends_at" > $1');
    expect(sql).toContain('ELSE s."base_price"');
  });

  it('sums money in integer cents (no float drift)', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney(['199.99', '0.01', 300])).toBe(500);
  });
});
