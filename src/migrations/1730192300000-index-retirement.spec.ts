import {
  RetireRedundantPaymentIndexes1730192300000,
  RETIRED_PAYMENT_INDEXES,
} from './1730192300000-RetireRedundantPaymentIndexes';
import {
  RetireRedundantSchedulingIndexes1730192400000,
  RETIRED_SCHEDULING_INDEXES,
} from './1730192400000-RetireRedundantSchedulingIndexes';
import {
  RetireRedundantPrefixIndexes1730192500000,
  RETIRED_PREFIX_INDEXES,
} from './1730192500000-RetireRedundantPrefixIndexes';
import {
  RetireUnusedIndexes1730192600000,
  RETIRED_UNUSED_INDEXES,
} from './1730192600000-RetireUnusedIndexes';

type State = { present: number; backs_constraint: number; cover_valid: number };
const fake = (state: (name: string) => State) => {
  const query = jest.fn(async (sql: string, params?: unknown[]) =>
    sql.includes('backs_constraint') ? [state(String(params?.[0]))] : [],
  );
  return {
    q: { query } as never,
    sql: () =>
      query.mock.calls
        .map(([s]) => s as string)
        .filter((s) => !s.includes('backs_constraint')),
  };
};

const cases = [
  [
    'payments/transactions/refunds',
    RetireRedundantPaymentIndexes1730192300000,
    RETIRED_PAYMENT_INDEXES,
  ],
  [
    'scheduling',
    RetireRedundantSchedulingIndexes1730192400000,
    RETIRED_SCHEDULING_INDEXES,
  ],
  [
    'prefix singles',
    RetireRedundantPrefixIndexes1730192500000,
    RETIRED_PREFIX_INDEXES,
  ],
  ['unused', RetireUnusedIndexes1730192600000, RETIRED_UNUSED_INDEXES],
] as const;

describe.each(cases)('index retirement migration: %s', (_label, M, list) => {
  beforeEach(() =>
    jest.spyOn(console, 'warn').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  it('runs outside a transaction (CONCURRENTLY)', () =>
    expect(new M().transaction).toBe(false));

  it('drops every listed index CONCURRENTLY when present, unconstrained and covered', async () => {
    const { q, sql } = fake(() => ({
      present: 1,
      backs_constraint: 0,
      cover_valid: 1,
    }));
    await new M().up(q);
    expect(sql()).toEqual(
      list.map((i) => `DROP INDEX CONCURRENTLY IF EXISTS "${i.name}"`),
    );
  });

  it('never drops an index that backs a constraint', async () => {
    const { q, sql } = fake(() => ({
      present: 1,
      backs_constraint: 1,
      cover_valid: 1,
    }));
    await new M().up(q);
    expect(sql()).toEqual([]);
  });

  it('keeps an index whose covering index is missing or invalid', async () => {
    const { q, sql } = fake(() => ({
      present: 1,
      backs_constraint: 0,
      cover_valid: 0,
    }));
    await new M().up(q);
    expect(sql()).toEqual(
      list
        .filter((i) => !i.coveredBy)
        .map((i) => `DROP INDEX CONCURRENTLY IF EXISTS "${i.name}"`),
    );
  });

  it('is a no-op for indexes already absent', async () => {
    const { q, sql } = fake(() => ({
      present: 0,
      backs_constraint: 0,
      cover_valid: 1,
    }));
    await new M().up(q);
    expect(sql()).toEqual([]);
  });

  it('never retires a unique or primary-key index (only plain CREATE INDEX restores)', () => {
    for (const i of list)
      expect(i.restore).toMatch(/^CREATE INDEX IF NOT EXISTS "/);
  });

  it('down restores every index, in reverse order', async () => {
    const { q, sql } = fake(() => ({
      present: 1,
      backs_constraint: 0,
      cover_valid: 1,
    }));
    await new M().down(q);
    expect(sql()).toEqual([...list].reverse().map((i) => i.restore));
  });
});
