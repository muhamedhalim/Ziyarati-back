import {
  COUNTER_COLLECTION_METHODS,
  toCollections,
  type CollectionRow,
} from './collection-methods';

const row = (
  method: string,
  amount: string,
  n = 1,
  card_type: string | null = null,
): CollectionRow => ({ method, card_type, amount, n });

describe('toCollections', () => {
  const amounts = (rows: CollectionRow[]) =>
    toCollections(rows).collections.map((c) => [c.method, c.amount, c.count]);

  it('lists every method in invoice order, 0 included', () => {
    expect(amounts([])).toEqual([
      ['cash', 0, 0],
      ['card', 0, 0],
      ['bank_transfer', 0, 0],
      ['online', 0, 0],
    ]);
    expect(toCollections([]).collectedTotal).toBe(0);
  });

  it('cash only, and card only, total what that method took', () => {
    expect(toCollections([row('cash', '120.50', 2)])).toMatchObject({
      collectedTotal: 120.5,
      collections: [{ method: 'cash', amount: 120.5, count: 2 }, {}, {}, {}],
    });
    const card = toCollections([row('card', '80.00', 1, 'mada')]);
    expect(card.collectedTotal).toBe(80);
    expect(card.collections[1]).toMatchObject({ amount: 80, count: 1 });
  });

  it('a mixed payment counts each part under its own method, and once in the total', () => {
    const r = toCollections([
      row('cash', '0.10'),
      row('card', '0.20', 1, 'visa'),
      row('card', '0.70', 1, 'mada'),
      row('bank_transfer', '33.33'),
    ]);
    expect(r.collections.map((c) => c.amount)).toEqual([0.1, 0.9, 33.33, 0]);
    expect(r.collectedTotal).toBe(34.33); // cents, no float noise
    expect(r.collections[1].cardTypes).toEqual([
      { cardType: 'mada', amount: 0.7, count: 1 },
      { cardType: 'gcc', amount: 0, count: 0 },
      { cardType: 'visa', amount: 0.2, count: 1 },
      { cardType: 'mastercard', amount: 0, count: 0 },
    ]);
  });

  it('an unrecorded card scheme or method is reported, never dropped from the total', () => {
    const r = toCollections([row('card', '10.00'), row('other', '5.00')]);
    expect(r.collections[1].cardTypes?.at(-1)).toEqual({
      cardType: 'other',
      amount: 10,
      count: 1,
    });
    expect(r.collections.at(-1)).toEqual({
      method: 'other',
      amount: 5,
      count: 1,
    });
    expect(r.collectedTotal).toBe(15);
  });

  it('a register lists only what is taken at the counter', () => {
    expect(
      toCollections([], COUNTER_COLLECTION_METHODS).collections.map(
        (c) => c.method,
      ),
    ).toEqual(['cash', 'card', 'bank_transfer']);
  });
});
