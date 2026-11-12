import {
  monthsTouched,
  overageUnits,
  priceOverage,
  toMinor,
  type CatalogPrice,
  type ItemMeasure,
} from './activation-quote';

const price = (
  over: Partial<CatalogPrice> & { itemKey: string },
): CatalogPrice => ({
  unitSize: 1,
  unitPriceMinor: 100,
  currency: 'SAR',
  ...over,
});
const catalog = (...rows: CatalogPrice[]) =>
  new Map(rows.map((r) => [r.itemKey, r]));

const credit = (over: Partial<ItemMeasure> = {}): ItemMeasure => ({
  itemKey: 'APPOINTMENTS',
  kind: 'credit',
  used: 0,
  createdInWindow: 0,
  limit: 100,
  ...over,
});
const capacity = (over: Partial<ItemMeasure> = {}): ItemMeasure => ({
  itemKey: 'customers',
  kind: 'capacity',
  used: 0,
  createdInWindow: 0,
  limit: 100,
  ...over,
});

describe('overageUnits', () => {
  it('is usage above the limit for a credit item, and zero within it', () => {
    expect(overageUnits(credit({ used: 130 }))).toBe(30);
    expect(overageUnits(credit({ used: 100 }))).toBe(0);
    expect(overageUnits(credit({ used: 5 }))).toBe(0);
  });

  it('is nothing at all when the plan has no limit', () => {
    expect(overageUnits(credit({ used: 1_000_000, limit: null }))).toBe(0);
    expect(
      overageUnits(
        capacity({ used: 1_000_000, createdInWindow: 1_000_000, limit: null }),
      ),
    ).toBe(0);
  });

  it('for a capacity item charges only what was created inside the trial window (never what the clinic already had)', () => {
    // 500 patients now, limit 100 → 400 over, but only 40 were added during the trial.
    expect(overageUnits(capacity({ used: 500, createdInWindow: 40 }))).toBe(40);
    // all 400 over the limit were created in the window → 400
    expect(overageUnits(capacity({ used: 500, createdInWindow: 400 }))).toBe(
      400,
    );
    // created in the window but still within the limit → nothing
    expect(overageUnits(capacity({ used: 90, createdInWindow: 90 }))).toBe(0);
    // a clinic that arrived over the limit and added nothing pays nothing
    expect(overageUnits(capacity({ used: 500, createdInWindow: 0 }))).toBe(0);
  });
});

describe('priceOverage', () => {
  it('prices whole catalog units, rounding the partial unit UP', () => {
    // 2,500 tokens over, sold per 1,000 at 5.00 → 3 units → 15.00
    const r = priceOverage(
      [credit({ itemKey: 'AI_TOKENS', used: 12_500, limit: 10_000 })],
      catalog(
        price({ itemKey: 'AI_TOKENS', unitSize: 1000, unitPriceMinor: 500 }),
      ),
      'SAR',
    );
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({
      overage: 2500,
      units: 3,
      amountMinor: 1500,
    });
    expect(r.totalMinor).toBe(1500);
  });

  it('adds every line up to the total, sorted by item key', () => {
    const r = priceOverage(
      [
        credit({ itemKey: 'WHATSAPP_MESSAGES', used: 60, limit: 50 }),
        credit({ itemKey: 'APPOINTMENTS', used: 130 }),
        capacity({
          itemKey: 'branches',
          used: 4,
          createdInWindow: 3,
          limit: 2,
        }),
      ],
      catalog(
        price({ itemKey: 'WHATSAPP_MESSAGES', unitPriceMinor: 10 }),
        price({ itemKey: 'APPOINTMENTS', unitPriceMinor: 200 }),
        price({ itemKey: 'branches', unitPriceMinor: 5000 }),
      ),
      'SAR',
    );
    expect(r.lines.map((l) => l.itemKey)).toEqual([
      'APPOINTMENTS',
      'WHATSAPP_MESSAGES',
      'branches',
    ]);
    expect(r.lines.map((l) => l.amountMinor)).toEqual([
      30 * 200,
      10 * 10,
      2 * 5000,
    ]);
    expect(r.totalMinor).toBe(6000 + 100 + 10000);
    expect(r.totalMinor).toBe(r.lines.reduce((s, l) => s + l.amountMinor, 0));
  });

  it('lists an item with no active price as NOT charged instead of guessing a price', () => {
    const r = priceOverage([credit({ used: 150 })], catalog(), 'SAR');
    expect(r.lines).toEqual([]);
    expect(r.totalMinor).toBe(0);
    expect(r.notCharged).toEqual([
      { itemKey: 'APPOINTMENTS', overage: 50, reason: 'NO_PRICE' },
    ]);
  });

  it('treats a zero price as not priced (never a free line)', () => {
    const r = priceOverage(
      [credit({ used: 150 })],
      catalog(price({ itemKey: 'APPOINTMENTS', unitPriceMinor: 0 })),
      'SAR',
    );
    expect(r.lines).toEqual([]);
    expect(r.notCharged[0].reason).toBe('NO_PRICE');
  });

  it('does not charge a price quoted in another currency', () => {
    const r = priceOverage(
      [credit({ used: 150 })],
      catalog(price({ itemKey: 'APPOINTMENTS', currency: 'USD' })),
      'SAR',
    );
    expect(r.lines).toEqual([]);
    expect(r.notCharged[0]).toMatchObject({
      itemKey: 'APPOINTMENTS',
      reason: 'CURRENCY_MISMATCH',
    });
  });

  it('matches currencies case-insensitively', () => {
    const r = priceOverage(
      [credit({ used: 101 })],
      catalog(price({ itemKey: 'APPOINTMENTS', currency: 'sar' })),
      'SAR',
    );
    expect(r.lines).toHaveLength(1);
  });

  it('returns nothing for a clinic that stayed within every limit', () => {
    const r = priceOverage(
      [credit({ used: 10 }), capacity({ used: 5, createdInWindow: 5 })],
      catalog(price({ itemKey: 'APPOINTMENTS' })),
      'SAR',
    );
    expect(r).toEqual({ lines: [], notCharged: [], totalMinor: 0 });
  });
});

describe('money helpers', () => {
  it('converts numeric strings to integer minor units without float noise', () => {
    expect(toMinor('199.00')).toBe(19900);
    expect(toMinor('0.29')).toBe(29);
    expect(toMinor('19.9')).toBe(1990);
    expect(toMinor(0.1 + 0.2)).toBe(30); // 0.30000000000000004 must not become 30.000…4 minor units
  });
});

describe('monthsTouched', () => {
  it('lists the UTC months a window spans', () => {
    expect(
      monthsTouched(
        new Date('2026-11-20T10:00:00Z'),
        new Date('2026-12-04T10:00:00Z'),
      ),
    ).toEqual(['2026-11', '2026-12']);
    expect(
      monthsTouched(
        new Date('2026-11-02T00:00:00Z'),
        new Date('2026-11-16T00:00:00Z'),
      ),
    ).toEqual(['2026-11']);
    expect(
      monthsTouched(
        new Date('2026-12-25T00:00:00Z'),
        new Date('2027-01-08T00:00:00Z'),
      ),
    ).toEqual(['2026-12', '2027-01']);
  });
});
