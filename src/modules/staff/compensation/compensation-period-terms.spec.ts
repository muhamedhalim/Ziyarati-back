import { postPeriodTerms } from './compensation-period-terms';

/** A fake `query` answering the three statements in order: versions, earned, insert. */
function fakeDb(versions: unknown[], earned: unknown[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const inserted: Array<{ kind: string; amount: unknown }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM "compensation_agreements"')) return versions;
    if (sql.includes('FROM "compensation_entries"')) return earned;
    if (sql.includes('INSERT INTO "compensation_entries"')) {
      // 11 columns: params after the 5 shared ones come in groups of 6.
      for (let i = 5; i < params.length; i += 6) {
        inserted.push({
          kind: params[i + 1] as string,
          amount: params[i + 2],
        });
      }
      return inserted;
    }
    return [];
  });
  return { query, calls, inserted };
}

const base = {
  tenantId: 'tenant-1',
  currency: 'SAR',
  timezone: 'Asia/Riyadh',
  trackingStartedAt: new Date('2026-01-01T00:00:00Z'),
  actorId: 'user-1',
};

describe('postPeriodTerms', () => {
  it('posts nothing when compensation is not tracked', async () => {
    const db = fakeDb([], []);
    const r = await postPeriodTerms(db, {
      ...base,
      period: '2026-10',
      trackingStartedAt: null,
    });
    expect(r).toEqual({ periodic: 0, minimumTopUp: 0, totalCents: 0 });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('tops the minimum up to the earned shortfall (US3 AC3: 1,000)', async () => {
    const db = fakeDb(
      [
        {
          id: 'agr-1',
          staffId: 'staff-1',
          effective_from: '2026-01-01',
          periodic_amount: null,
          monthly_minimum: '5000.00',
        },
      ],
      [{ staffId: 'staff-1', earned: '4000.00' }],
    );
    const r = await postPeriodTerms(db, { ...base, period: '2026-10' });
    expect(r).toEqual({ periodic: 0, minimumTopUp: 1, totalCents: 100000 });
    expect(db.inserted).toEqual([{ kind: 'MINIMUM_TOPUP', amount: 1000 }]);
    const insert = db.calls[db.calls.length - 1];
    expect(insert.params).toContain('minimum:staff-1:2026-10');
  });

  it('posts nothing for a minimum the doctor already reached', async () => {
    const db = fakeDb(
      [
        {
          id: 'agr-1',
          staffId: 'staff-1',
          effective_from: '2026-01-01',
          periodic_amount: null,
          monthly_minimum: '5000.00',
        },
      ],
      [{ staffId: 'staff-1', earned: '5200.00' }],
    );
    const r = await postPeriodTerms(db, { ...base, period: '2026-10' });
    expect(r.totalCents).toBe(0);
    expect(db.calls.some((c) => c.sql.includes('INSERT'))).toBe(false);
  });

  it('prorates a version that starts mid-month by its covered days (US3 AC10: 500 / 1,500)', async () => {
    // June has 30 days; the version covers 16..30 = 15 days.
    const db = fakeDb(
      [
        {
          id: 'agr-2',
          staffId: 'staff-2',
          effective_from: '2026-06-16',
          periodic_amount: 1000,
          monthly_minimum: '3000.00',
        },
      ],
      [],
    );
    const r = await postPeriodTerms(db, { ...base, period: '2026-06' });
    expect(r.periodic).toBe(1);
    expect(r.minimumTopUp).toBe(1);
    expect(db.inserted).toEqual([
      { kind: 'PERIODIC', amount: 500 },
      { kind: 'MINIMUM_TOPUP', amount: 1500 },
    ]);
  });

  it('is set-based: the statement count does not grow with the doctors', async () => {
    const versions = Array.from({ length: 25 }, (_, i) => ({
      id: `agr-${i}`,
      staffId: `staff-${i}`,
      effective_from: '2026-01-01',
      periodic_amount: '100.00',
      monthly_minimum: null,
    }));
    const db = fakeDb(versions, []);
    const r = await postPeriodTerms(db, { ...base, period: '2026-10' });
    expect(r.periodic).toBe(25);
    expect(db.query).toHaveBeenCalledTimes(3);
  });

  it('does not count a day before the compensation go-live as covered', async () => {
    // Go-live Oct 16 → 16 of 31 days covered: 1000 × 16/31 = 516.13
    const db = fakeDb(
      [
        {
          id: 'agr-3',
          staffId: 'staff-3',
          effective_from: '2026-01-01',
          periodic_amount: 1000,
          monthly_minimum: null,
        },
      ],
      [],
    );
    await postPeriodTerms(db, {
      ...base,
      period: '2026-10',
      trackingStartedAt: new Date('2026-10-16T00:00:00+03:00'),
    });
    expect(db.inserted).toEqual([{ kind: 'PERIODIC', amount: 516.13 }]);
  });
});
