import {
  EVENT_BRANCH_FILTER_SQL,
  REFUND_CLASS,
  REFUND_CLASS_SQL,
  classifyRefund,
  clinicMoneyEventsSql,
  queryCollectedRevenueNet,
  queryCollectedRevenueTotals,
  queryCollectionsByMethod,
} from './collected-revenue.sql';

/**
 * Spec 018, T024 — unit level: the refund classifier's truth table and the SQL
 * the authority builds. Behaviour on data is in `collected-revenue.real-data.spec.ts`.
 */
describe('classifyRefund (OD-12)', () => {
  const sale = { hasRecognisedVisitSale: true, hasIssuedNonVisitInvoice: false };
  const manual = { hasRecognisedVisitSale: false, hasIssuedNonVisitInvoice: true };
  const none = { hasRecognisedVisitSale: false, hasIssuedNonVisitInvoice: false };

  it.each([
    ['CREDIT', sale, REFUND_CLASS.SALES],
    [null, sale, REFUND_CLASS.SALES], // legacy NULL = CREDIT (plan §11)
    [undefined, sale, REFUND_CLASS.SALES],
    ['CREDIT', manual, REFUND_CLASS.SALES], // C18: non-visit sales are in Net Sales
    [null, manual, REFUND_CLASS.SALES],
    ['RETURN', sale, REFUND_CLASS.COLLECTION_REVERSAL],
    ['RETURN', manual, REFUND_CLASS.COLLECTION_REVERSAL],
    ['RETURN', none, REFUND_CLASS.COLLECTION_REVERSAL], // RETURN wins for either kind of link
    ['CREDIT', none, REFUND_CLASS.PREPAYMENT],
    [null, none, REFUND_CLASS.PREPAYMENT],
  ] as const)('effect %s + %j → %s', (effect, facts, expected) => {
    expect(classifyRefund({ invoiceEffect: effect, ...facts })).toBe(expected);
  });

  it('every class is reachable and the three are distinct', () => {
    expect(new Set(Object.values(REFUND_CLASS)).size).toBe(3);
  });
});

describe('clinicMoneyEventsSql', () => {
  const sql = clinicMoneyEventsSql();

  it('is scoped by tenant ($1) in BOTH legs, so a clinic can never read another clinic’s money', () => {
    expect(sql.match(/"tenantId" = \$1/g)?.length).toBe(2);
  });

  it('counts the captured statuses (incl. REFUNDED) and only clinic purposes, never platform money', () => {
    expect(sql).toContain(`'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'`);
    expect(sql).toContain(`'BOOKING', 'MANUAL'`);
    for (const platform of ['ADDON', 'BILLING_UPGRADE', 'SUBSCRIPTION']) {
      expect(sql).not.toContain(platform);
    }
  });

  it('uses only SUCCEEDED refunds, dated by completion, and excludes soft-deleted payments', () => {
    expect(sql).toContain(`r."status" = 'SUCCEEDED'`);
    expect(sql).toContain(`COALESCE(r."completed_at", r."created_at")`);
    expect(sql.match(/"deleted_at" IS NULL/g)?.length).toBe(2);
  });

  it('branch = COALESCE(payment branch, visit branch) in both legs', () => {
    expect(sql.match(/COALESCE\(p\."branchId", a\."branchId"\)/g)?.length).toBe(
      2,
    );
  });

  it('the currency operator flips for the "excluded and disclosed" variant', () => {
    expect(clinicMoneyEventsSql({ currency: '<>' })).toContain(
      `p."currency" <> $2`,
    );
    expect(sql).toContain(`p."currency" = $2`);
  });

  it('embeds the refund classification once', () => {
    expect(sql).toContain(REFUND_CLASS_SQL);
  });

  it('an empty branch list fails closed: the filter is ANY of the list, and NULL means unrestricted', () => {
    expect(EVENT_BRANCH_FILTER_SQL).toBe(
      `($5::uuid[] IS NULL OR e.branch_id = ANY($5::uuid[]))`,
    );
  });
});

describe('statement builders (one statement per call)', () => {
  const rows = (row: Record<string, string>) => ({
    query: jest.fn().mockResolvedValue([row]),
  });

  it('totals: one query, binds tenant, currency, window and branch scope in order', async () => {
    const db = rows({
      gross: '200.00',
      refunds: '50.00',
      r_sales: '30.00',
      r_reversal: '20.00',
      r_prepayment: '0.00',
    });
    const start = new Date('2026-11-01T00:00:00Z');
    const end = new Date('2026-11-30T23:59:59Z');
    const t = await queryCollectedRevenueTotals(db, {
      tenantId: 't1',
      currency: 'SAR',
      window: { start, end },
      branchIds: ['b1'],
    });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual(['t1', 'SAR', start, end, ['b1']]);
    expect(t).toEqual({
      grossCollections: 200,
      refunds: { total: 50, sales: 30, collectionReversal: 20, prepayment: 0 },
      collectedRevenue: 150,
    });
  });

  it('no window and no branch scope bind NULLs (all time, every branch)', async () => {
    const db = rows({ sum: '10.50' });
    const net = await queryCollectedRevenueNet(db, {
      tenantId: 't1',
      currency: 'SAR',
    });
    expect(net).toBe(10.5);
    expect(db.query.mock.calls[0][1]).toEqual(['t1', 'SAR', null, null, null]);
  });

  it('collected revenue may be negative (a refund completes in a later period)', async () => {
    const db = rows({
      gross: '0.00',
      refunds: '20.00',
      r_sales: '0',
      r_reversal: '20.00',
      r_prepayment: '0',
    });
    const t = await queryCollectedRevenueTotals(db, {
      tenantId: 't1',
      currency: 'SAR',
    });
    expect(t.collectedRevenue).toBe(-20);
  });

  it('collections by method: the payments join carries its own tenant predicate ($1), not only the events subquery', async () => {
    const db = { query: jest.fn().mockResolvedValue([]) };
    await queryCollectionsByMethod(db, { tenantId: 't1', currency: 'SAR' });
    const [sql, params] = db.query.mock.calls[0];
    expect(params[0]).toBe('t1');
    expect(sql).toMatch(
      /JOIN "payments" p ON p\."id" = e\.payment_id AND p\."tenantId" = \$1/,
    );
  });
});
