/**
 * Spec 018, US4 — the daily cash close's ledger side against REAL Postgres (tasks T085,
 * T086; quickstart S5.1, S5.4, S5.7, US4 AC6 and AC9): the expected-cash computation, and the
 * cash-day rule (FR-039f) in `recordTreasuryMovement`. Needs a migrated Postgres via
 * `SeedDataSource` (`DATABASE_URL`) — never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { AppError, ErrorCode } from '../../common/errors';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { queryCashDayBreakdown } from './cash-close-breakdown';
import { queryCashPosition } from './cash-closing.service';
import {
  ensureCashBox,
  ensureDefaultBank,
  type TreasuryAccountRef,
} from './treasury-accounts';
import {
  addDays,
  latestClosedCashDate,
  recordTreasuryMovement,
  type TreasuryMovementInput,
} from './treasury-movements';

describe('cash-day rule and expected cash — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  let branchId = '';
  let box: TreasuryAccountRef;
  let bank: TreasuryAccountRef;
  let seq = 0;

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  /** A movement in the cash box (or `account`). Automatic unless `businessDate` is given. */
  const move = (
    over: Partial<TreasuryMovementInput> & {
      direction: 'IN' | 'OUT';
      amountCents: number;
    },
    account: TreasuryAccountRef = box,
  ) =>
    ds.transaction((m) =>
      recordTreasuryMovement(m, {
        account,
        currency: 'SAR',
        category:
          over.direction === 'IN' ? 'PATIENT_COLLECTION' : 'EXPENSE_PAYMENT',
        sourceType: 'payment',
        sourceId: null,
        sourceKey: `cdr:${tenantId}:${++seq}`,
        paymentMethod: 'cash',
        ...over,
      }),
    );

  /** A close row in the given status, as the cash-close service would leave it. */
  const setClose = async (
    businessDate: string,
    status: 'OPEN' | 'SUBMITTED' | 'APPROVED' | 'REJECTED',
  ) => {
    await ds.query(
      `INSERT INTO cash_closings ("tenantId","branchId","accountId","business_date","status")
       VALUES ($1,$2,$3,$4::date,$5)
       ON CONFLICT ("tenantId","accountId","business_date") DO UPDATE SET status = EXCLUDED.status`,
      [tenantId, branchId, box.id, businessDate, status],
    );
  };
  const clearCloses = () =>
    ds.query(`DELETE FROM cash_closings WHERE "tenantId" = $1`, [tenantId]);

  const dateOf = (v: string | Date): string =>
    typeof v === 'string'
      ? v.slice(0, 10)
      : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;

  const rowOf = async (movementId: string) => {
    const [r] = await ds.query(
      `SELECT business_date, original_business_date FROM treasury_movements WHERE id = $1`,
      [movementId],
    );
    return {
      date: dateOf(r.business_date),
      original: r.original_business_date
        ? dateOf(r.original_business_date)
        : null,
    };
  };

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
      available = true;
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1,$2,$3,$4,true, now() at time zone 'utc') RETURNING id`,
      [
        `cdr ${suffix}`,
        `cdr-${suffix}`,
        `cdr-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    tenantId = t.id;
    [{ id: branchId }] = await ds.query(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'CDR Branch','Asia/Riyadh',true) RETURNING id`,
      [tenantId],
    );
    // Treasury tracking starts well before the dates used here.
    await readFinanceSettings(ds.manager, tenantId);
    await ds.query(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2026-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [tenantId],
    );
    box = await ds.transaction((m) =>
      ensureCashBox(m, tenantId, branchId, 'SAR'),
    );
    bank = await ds.transaction((m) => ensureDefaultBank(m, tenantId, 'SAR'));
  }, 60_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const sql of [
        `DELETE FROM cash_closing_submissions WHERE "tenantId"=$1`,
        `DELETE FROM cash_closings WHERE "tenantId"=$1`,
        `DELETE FROM finance_state_transitions WHERE "tenantId"=$1`,
        `DELETE FROM treasury_adjustments WHERE "tenantId"=$1`,
        `DELETE FROM treasury_movements WHERE "tenantId"=$1`,
        `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
        `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
        `DELETE FROM financial_periods WHERE "tenantId"=$1`,
        `DELETE FROM branches WHERE "tenantId"=$1`,
        `DELETE FROM tenants WHERE id=$1`,
      ]) {
        await qr.query(sql, [tenantId]);
      }
      await qr.commitTransaction();
    } catch {
      if (qr.isTransactionActive) await qr.rollbackTransaction();
    } finally {
      await qr.release();
    }
    await ds.destroy();
  });

  describe('expected cash (FR-039b, S5.1)', () => {
    guard(
      'opening 500 + cash in 1,200 - cash out 300 = 1,400; the 400 card payment in the bank is not part of it',
      async () => {
        await move({
          direction: 'IN',
          amountCents: 50_000,
          category: 'OPENING_BALANCE',
          sourceType: 'opening',
          businessDate: '2026-03-09',
        });
        await move({
          direction: 'IN',
          amountCents: 70_000,
          businessDate: '2026-03-10',
        });
        await move({
          direction: 'IN',
          amountCents: 50_000,
          businessDate: '2026-03-10',
        });
        await move({
          direction: 'OUT',
          amountCents: 30_000,
          businessDate: '2026-03-10',
        });
        // card money lands in a bank account, never the cash box
        await move(
          {
            direction: 'IN',
            amountCents: 40_000,
            paymentMethod: 'card',
            businessDate: '2026-03-10',
          },
          bank,
        );
        // a later day must not leak into 10 March
        await move({
          direction: 'IN',
          amountCents: 99_900,
          businessDate: '2026-03-11',
        });

        const p = await queryCashPosition(
          ds.manager,
          tenantId,
          box.id,
          '2026-03-10',
        );
        expect(p).toEqual({
          openingCents: 50_000,
          cashInCents: 120_000,
          cashOutCents: 30_000,
          expectedCents: 140_000,
        });
        // 11 March opens with 10 March's end balance (skipped days are included automatically)
        const next = await queryCashPosition(
          ds.manager,
          tenantId,
          box.id,
          '2026-03-12',
        );
        expect(next.openingCents).toBe(140_000 + 99_900);
        expect(next.cashInCents).toBe(0);
        expect(next.expectedCents).toBe(239_900);
      },
    );

    guard(
      "cash out by reason adds up to the position's cash out, physical outflows first, corrections last, bank outflows never",
      async () => {
        const date = '2026-04-14';
        const out = (
          category: TreasuryMovementInput['category'],
          amountCents: number,
          account: TreasuryAccountRef = box,
          paymentMethod = 'cash',
        ) =>
          move(
            {
              direction: 'OUT',
              amountCents,
              category,
              businessDate: date,
              paymentMethod,
              sourceType: category === 'ADJUSTMENT' ? 'adjustment' : 'payment',
              reason: category === 'ADJUSTMENT' ? 'count correction' : null,
            },
            account,
          );
        await move({
          direction: 'IN',
          amountCents: 100_000,
          businessDate: date,
        });
        await out('ADJUSTMENT', 1_000);
        await out('TRANSFER', 20_000);
        await out('EXPENSE_PAYMENT', 7_000);
        await out('EXPENSE_PAYMENT', 3_000);
        await out('PATIENT_REFUND', 5_000);
        await out('COMPENSATION_PAYOUT', 9_000);
        // electronic money leaving the BANK is not the drawer's
        await out('PATIENT_REFUND', 4_000, bank, 'card');
        await out('EXPENSE_PAYMENT', 9_900, bank, 'card');

        const [position, breakdown] = await Promise.all([
          queryCashPosition(ds.manager, tenantId, box.id, date),
          queryCashDayBreakdown(ds.manager, tenantId, box, date),
        ]);
        expect(breakdown.cashOutItems).toEqual([
          { category: 'PATIENT_REFUND', amount: 50, count: 1 },
          { category: 'EXPENSE_PAYMENT', amount: 100, count: 2 },
          { category: 'COMPENSATION_PAYOUT', amount: 90, count: 1 },
          { category: 'TRANSFER', amount: 200, count: 1 },
          { category: 'ADJUSTMENT', amount: 10, count: 1 },
        ]);
        const sumCents = breakdown.cashOutItems.reduce(
          (s, i) => s + Math.round(i.amount * 100),
          0,
        );
        expect(sumCents).toBe(position.cashOutCents);
        expect(position.cashOutCents).toBe(45_000);
        expect(position.expectedCents).toBe(
          position.openingCents + 100_000 - 45_000,
        );
        // every invoice method is listed even on a day with no payment rows
        expect(breakdown.collections.map((c) => [c.method, c.amount])).toEqual([
          ['cash', 0],
          ['card', 0],
          ['bank_transfer', 0],
          ['online', 0],
        ]);
      },
    );

    guard('an empty cash box has an all-zero position, not nulls', async () => {
      const p = await queryCashPosition(
        ds.manager,
        tenantId,
        randomUUID(),
        '2026-03-10',
      );
      expect(p).toEqual({
        openingCents: 0,
        cashInCents: 0,
        cashOutCents: 0,
        expectedCents: 0,
      });
    });

    guard('the position is ONE statement', async () => {
      let n = 0;
      const spy = {
        query: (sql: string, params?: unknown[]) => {
          n++;
          return ds.query(sql, params);
        },
      };
      await queryCashPosition(spy, tenantId, box.id, '2026-03-10');
      expect(n).toBe(1);
    });
  });

  describe('the cash-day rule (FR-039f, S5.4, S5.7, US4 AC9)', () => {
    beforeEach(async () => {
      if (available) await clearCloses();
    });

    guard('no close: nothing is refused and nothing is shifted', async () => {
      expect(
        await latestClosedCashDate(ds.manager, tenantId, box.id),
      ).toBeNull();
      const mv = await move({
        direction: 'OUT',
        amountCents: 1_000,
        businessDate: '2026-04-01',
      });
      expect(await rowOf(mv!.id)).toEqual({
        date: '2026-04-01',
        original: null,
      });
    });

    guard(
      'with 18 Nov APPROVED and 17 Nov never closed: a user-dated cash movement on 17 or 18 Nov is refused (409 CASH_DAY_CLOSED), 19 Nov is fine',
      async () => {
        await setClose('2026-11-18', 'APPROVED');
        for (const day of ['2026-11-17', '2026-11-18']) {
          const err = await move({
            direction: 'OUT',
            amountCents: 5_000,
            businessDate: day,
          }).catch((e) => e);
          expect(err).toBeInstanceOf(AppError);
          expect((err as AppError).code).toBe(ErrorCode.CASH_DAY_CLOSED);
        }
        const ok = await move({
          direction: 'OUT',
          amountCents: 5_000,
          businessDate: '2026-11-19',
        });
        expect(await rowOf(ok!.id)).toEqual({
          date: '2026-11-19',
          original: null,
        });
        // nothing was written for the refused attempts
        const [{ n }] = await ds.query(
          `SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND business_date IN ('2026-11-17','2026-11-18')`,
          [box.id],
        );
        expect(n).toBe(0);
      },
    );

    guard(
      'an automatic event (a counter refund) of 17 Nov lands on 19 Nov with original_business_date 17 Nov; one of 18 Nov likewise',
      async () => {
        await setClose('2026-11-18', 'APPROVED');
        const refund = await move({
          direction: 'OUT',
          amountCents: 2_500,
          category: 'PATIENT_REFUND',
          sourceType: 'refund',
          occurredAt: new Date('2026-11-17T09:00:00Z'),
        });
        expect(await rowOf(refund!.id)).toEqual({
          date: '2026-11-19',
          original: '2026-11-17',
        });
        const payment = await move({
          direction: 'IN',
          amountCents: 7_000,
          occurredAt: new Date('2026-11-18T10:00:00Z'),
        });
        expect(await rowOf(payment!.id)).toEqual({
          date: '2026-11-19',
          original: '2026-11-18',
        });
        // a day after the close is untouched
        const later = await move({
          direction: 'IN',
          amountCents: 100,
          occurredAt: new Date('2026-11-20T10:00:00Z'),
        });
        expect(await rowOf(later!.id)).toEqual({
          date: '2026-11-20',
          original: null,
        });
      },
    );

    guard(
      'a SUBMITTED close already blocks the day; REJECTED and OPEN closes do not',
      async () => {
        await setClose('2026-12-05', 'SUBMITTED');
        const blocked = await move({
          direction: 'OUT',
          amountCents: 100,
          businessDate: '2026-12-05',
        }).catch((e) => e);
        expect((blocked as AppError).code).toBe(ErrorCode.CASH_DAY_CLOSED);

        await setClose('2026-12-05', 'REJECTED');
        const afterReject = await move({
          direction: 'OUT',
          amountCents: 100,
          businessDate: '2026-12-05',
        });
        expect(await rowOf(afterReject!.id)).toEqual({
          date: '2026-12-05',
          original: null,
        });

        await setClose('2026-12-06', 'OPEN');
        const open = await move({
          direction: 'OUT',
          amountCents: 100,
          businessDate: '2026-12-06',
        });
        expect(await rowOf(open!.id)).toEqual({
          date: '2026-12-06',
          original: null,
        });
      },
    );

    guard(
      'the latest SUBMITTED / APPROVED date is the cut-off, whatever order the closes were made in',
      async () => {
        await setClose('2026-12-10', 'APPROVED');
        await setClose('2026-12-12', 'SUBMITTED');
        await setClose('2026-12-14', 'REJECTED');
        expect(await latestClosedCashDate(ds.manager, tenantId, box.id)).toBe(
          '2026-12-12',
        );
        const err = await move({
          direction: 'OUT',
          amountCents: 100,
          businessDate: '2026-12-11',
        }).catch((e) => e);
        expect((err as AppError).code).toBe(ErrorCode.CASH_DAY_CLOSED);
      },
    );

    guard(
      'the close difference posts on the closed day it corrects (bypass), nowhere else',
      async () => {
        await setClose('2026-12-20', 'SUBMITTED');
        const diff = await move({
          direction: 'OUT',
          amountCents: 2_000,
          category: 'CASH_CLOSE_DIFFERENCE',
          sourceType: 'adjustment',
          businessDate: '2026-12-20',
          bypassCashDayRule: true,
        });
        expect(await rowOf(diff!.id)).toEqual({
          date: '2026-12-20',
          original: null,
        });
      },
    );

    guard('a bank account is never affected by a cash close', async () => {
      await setClose('2026-12-25', 'APPROVED');
      const mv = await move(
        {
          direction: 'IN',
          amountCents: 300,
          businessDate: '2026-12-24',
          paymentMethod: 'card',
        },
        bank,
      );
      expect(await rowOf(mv!.id)).toEqual({
        date: '2026-12-24',
        original: null,
      });
    });

    guard(
      'a replayed automatic event keeps its first (shifted) date and creates nothing',
      async () => {
        await setClose('2027-01-10', 'APPROVED');
        const key = `cdr:replay:${randomUUID()}`;
        const first = await move({
          direction: 'IN',
          amountCents: 400,
          sourceKey: key,
          occurredAt: new Date('2027-01-09T10:00:00Z'),
        });
        const again = await move({
          direction: 'IN',
          amountCents: 400,
          sourceKey: key,
          occurredAt: new Date('2027-01-09T10:00:00Z'),
        });
        expect(again!.id).toBe(first!.id);
        expect(again!.created).toBe(false);
        expect(first!.businessDate).toBe('2027-01-11');
      },
    );
  });

  describe('addDays', () => {
    it('adds whole calendar days across month, year and leap boundaries', () => {
      expect(addDays('2026-11-18', 1)).toBe('2026-11-19');
      expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
      expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
      expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
      expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    });
  });
});
