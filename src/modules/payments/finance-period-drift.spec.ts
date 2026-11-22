import { countPeriodDrift, detectMonthDrift, type StoredMonth } from './finance-period-drift';

/**
 * A fake DB for the three authority statements the drift check recomputes. The
 * collected-revenue statement is recognised by its table, the rest by theirs.
 */
function db(live: { gross: string; refunds: string; expenses: string; comp: string }) {
  return {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('"expense_allocations"')) {
        return [{ total: live.expenses, unattributed: '0' }];
      }
      if (sql.includes('"compensation_entries"')) {
        return [{ branchId: null, total: live.comp }];
      }
      if (sql.includes('"financial_periods"')) return [];
      // collected revenue: one row of totals
      return [
        {
          gross: live.gross,
          refunds_total: live.refunds,
          refunds_sales: live.refunds,
          refunds_collection_reversal: '0',
          refunds_prepayment: '0',
          gross_collections: live.gross,
          total_refunds: live.refunds,
          sales_refunds: live.refunds,
          collection_reversals: '0',
          prepayment_refunds: '0',
        },
      ];
    }),
  };
}

const stored = (): StoredMonth => ({
  tenantId: 't1',
  period: '2026-10',
  snapshot: {
    currency: 'SAR',
    timezone: 'Asia/Riyadh',
    from: '2026-10-01',
    to: '2026-10-31',
    summary: {
      metrics: {
        grossCollections: 800,
        refunds: { total: 50 },
        collectedRevenue: 750,
        operatingExpenses: 200,
        doctorCompensation: 300,
      },
    },
  },
});

describe('finance period drift', () => {
  it('reports no drift for a month whose live figures equal the snapshot', async () => {
    const d = db({ gross: '800', refunds: '50', expenses: '200', comp: '300' });
    const drifted = await detectMonthDrift(d, stored());
    expect(drifted).not.toContain('operatingExpenses');
    expect(drifted).not.toContain('doctorCompensation');
  });

  it('names the figure a late write changed (an expense added to a closed month)', async () => {
    const d = db({ gross: '800', refunds: '50', expenses: '250', comp: '300' });
    const drifted = await detectMonthDrift(d, stored());
    expect(drifted).toContain('operatingExpenses');
    expect(drifted).not.toContain('doctorCompensation');
  });

  it('ignores a snapshot it cannot read (old schema) instead of failing', async () => {
    const drifted = await detectMonthDrift(db({ gross: '0', refunds: '0', expenses: '0', comp: '0' }), {
      tenantId: 't1',
      period: '2026-10',
      snapshot: {},
    });
    expect(drifted).toEqual([]);
  });

  it('is bounded: an exhausted time budget checks nothing more', async () => {
    const d = {
      query: jest.fn(async (sql: string) =>
        sql.includes('"financial_periods"')
          ? [
              { tenantId: 't1', period: '2026-10', snapshot: stored().snapshot },
              { tenantId: 't2', period: '2026-10', snapshot: stored().snapshot },
            ]
          : [],
      ),
    };
    const r = await countPeriodDrift(d, { budgetMs: -1 });
    expect(r).toEqual({ checked: 0, drifted: 0 });
  });
});
