/**
 * Spec 018, US4 / US7 — the treasury core against REAL Postgres (tasks T051, T052, T056,
 * T057): lazy account creation under concurrency, the movement writer (tracking start,
 * replay, period shift, currency), balances, and the clearing-opening calculation.
 * Needs a migrated Postgres via `SeedDataSource` (`DATABASE_URL`) — never the dev or
 * production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { AppError, ErrorCode } from '../../common/errors';
import {
  ensureCashBox,
  ensureClearing,
  ensureDefaultBank,
} from './treasury-accounts';
import { recordTreasuryMovement } from './treasury-movements';
import {
  queryAccountBalances,
  queryNetCashFlow,
} from './treasury-balances.sql';
import {
  createClearingOpeningProposal,
  proposeClearingOpening,
  recordOpeningBalance,
} from './treasury-openings';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { todayInZone } from '../analytics/analytics.constants';
import { FinancialMetricsService } from '../payments/financial-metrics.service';
import { recordTransition } from '../finance-periods/finance-transitions';

const DAY = 86_400_000;

describe('treasury core — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  let branchId = '';
  let started: Date;

  const mkTenant = async (label: string) => {
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1,$2,$3,$4,true, now() at time zone 'utc') RETURNING id`,
      [
        `${label} ${suffix}`,
        `${label}-${suffix}`,
        `${label}-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    return t.id as string;
  };

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
      available = true;
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    tenantId = await mkTenant('trs');
    [{ id: branchId }] = await ds.query(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'TR Branch','Asia/Riyadh',true) RETURNING id`,
      [tenantId],
    );
    started = (await readFinanceSettings(ds.manager, tenantId))
      .treasuryTrackingStartedAt!;
  }, 60_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const sql of [
        `DELETE FROM finance_state_transitions WHERE "tenantId"=$1`,
        `DELETE FROM treasury_adjustments WHERE "tenantId"=$1`,
        `DELETE FROM treasury_movement_matches WHERE "tenantId"=$1`,
        `DELETE FROM treasury_movements WHERE "tenantId"=$1`,
        `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
        `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
        `DELETE FROM refunds WHERE "tenantId"=$1`,
        `DELETE FROM settlement_items WHERE payment_id IN (SELECT id FROM payments WHERE "tenantId"=$1)`,
        `DELETE FROM settlements WHERE "tenantId"=$1`,
        `DELETE FROM payments WHERE "tenantId"=$1`,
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

  describe('account ensure functions (T051)', () => {
    guard(
      'ten concurrent ensures create exactly ONE cash box, ONE clearing account and ONE default bank',
      async () => {
        const run = <T>(fn: (m: DataSource['manager']) => Promise<T>) =>
          Promise.all(
            Array.from({ length: 10 }, () => ds.transaction((m) => fn(m))),
          );
        const boxes = await run((m) =>
          ensureCashBox(m, tenantId, branchId, 'SAR'),
        );
        const clearing = await run((m) => ensureClearing(m, tenantId, 'SAR'));
        const banks = await run((m) => ensureDefaultBank(m, tenantId, 'SAR'));
        expect(new Set(boxes.map((a) => a.id)).size).toBe(1);
        expect(new Set(clearing.map((a) => a.id)).size).toBe(1);
        expect(new Set(banks.map((a) => a.id)).size).toBe(1);
        expect(boxes[0].timezone).toBe('Asia/Riyadh');
        const [{ n }] = await ds.query(
          `SELECT count(*)::int AS n FROM treasury_accounts WHERE "tenantId" = $1`,
          [tenantId],
        );
        expect(n).toBe(3);
        // the default bank became the clinic default
        const settings = await readFinanceSettings(ds.manager, tenantId);
        expect(settings.defaultBankAccountId).toBe(banks[0].id);
      },
    );

    guard(
      'an unsupported currency and a branch of another clinic are refused',
      async () => {
        await expect(
          ds.transaction((m) => ensureCashBox(m, tenantId, branchId, 'KWD')),
        ).rejects.toBeInstanceOf(AppError);
        const otherTenant = await mkTenant('trs-other');
        const [{ id: otherBranch }] = await ds.query(
          `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'Other','UTC',true) RETURNING id`,
          [otherTenant],
        );
        await expect(
          ds.transaction((m) => ensureCashBox(m, tenantId, otherBranch, 'SAR')),
        ).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
        await ds.query(`DELETE FROM branches WHERE id = $1`, [otherBranch]);
        await ds.query(
          `DELETE FROM tenant_finance_settings WHERE "tenantId" = $1`,
          [otherTenant],
        );
        await ds.query(`DELETE FROM tenants WHERE id = $1`, [otherTenant]);
      },
    );
  });

  describe('recordTreasuryMovement (T052)', () => {
    guard(
      'writes an inflow, replays by source key, and keeps the balance exact',
      async () => {
        const box = await ds.transaction((m) =>
          ensureCashBox(m, tenantId, branchId, 'SAR'),
        );
        const input = {
          account: box,
          direction: 'IN' as const,
          amountCents: 25_000,
          currency: 'SAR',
          category: 'PATIENT_COLLECTION' as const,
          sourceType: 'payment' as const,
          sourceId: randomUUID(),
          sourceKey: `payment:${randomUUID()}:collect`,
        };
        const first = await ds.transaction((m) =>
          recordTreasuryMovement(m, input),
        );
        const again = await ds.transaction((m) =>
          recordTreasuryMovement(m, input),
        );
        expect(first?.created).toBe(true);
        expect(again?.created).toBe(false);
        expect(again?.id).toBe(first?.id);
        const balances = await queryAccountBalances(
          ds,
          tenantId,
          [box.id],
          '9999-12-31',
        );
        expect(balances.get(box.id)).toBe(250);
      },
    );

    guard(
      'a movement before the tracking start (or in another currency) writes nothing / is refused',
      async () => {
        const box = await ds.transaction((m) =>
          ensureCashBox(m, tenantId, branchId, 'SAR'),
        );
        const before = await ds.transaction((m) =>
          recordTreasuryMovement(m, {
            account: box,
            direction: 'IN',
            amountCents: 100,
            currency: 'SAR',
            category: 'PATIENT_COLLECTION',
            occurredAt: new Date(started.getTime() - DAY),
            sourceType: 'payment',
            sourceId: randomUUID(),
            sourceKey: `payment:${randomUUID()}:collect`,
          }),
        );
        expect(before).toBeNull();
        await expect(
          ds.transaction((m) =>
            recordTreasuryMovement(m, {
              account: box,
              direction: 'IN',
              amountCents: 100,
              currency: 'USD',
              category: 'PATIENT_COLLECTION',
              sourceType: 'payment',
              sourceId: randomUUID(),
              sourceKey: `payment:${randomUUID()}:collect`,
            }),
          ),
        ).rejects.toMatchObject({ code: ErrorCode.CURRENCY_MISMATCH });
      },
    );

    guard(
      'a closed month refuses a user-entered date and SHIFTS an automatic event, keeping the original date',
      async () => {
        const bank = await ds.transaction((m) =>
          ensureDefaultBank(m, tenantId, 'SAR'),
        );
        const closedMonth = '2020-01';
        const thisMonth = todayInZone('Asia/Riyadh').slice(0, 7);
        await ds.query(
          `INSERT INTO financial_periods ("tenantId", period, status, snapshot, version) VALUES ($1,$2,'CLOSED','{}'::jsonb,1)`,
          [tenantId, closedMonth],
        );
        try {
          await expect(
            ds.transaction((m) =>
              recordTreasuryMovement(m, {
                account: bank,
                direction: 'IN',
                amountCents: 500,
                currency: 'SAR',
                category: 'TRANSFER',
                businessDate: '2020-01-15',
                sourceType: 'transfer',
                sourceId: randomUUID(),
                sourceKey: `transfer:${randomUUID()}:in`,
                requireTracked: true,
              }),
            ),
          ).rejects.toMatchObject({ code: ErrorCode.PERIOD_CLOSED });

          // an automatic event in a CLOSED current month moves to the next open month, original date kept
          await ds.query(
            `INSERT INTO financial_periods ("tenantId", period, status, snapshot, version) VALUES ($1,$2,'CLOSED','{}'::jsonb,1)`,
            [tenantId, thisMonth],
          );
          const shifted = await ds.transaction((m) =>
            recordTreasuryMovement(m, {
              account: bank,
              direction: 'OUT',
              amountCents: 300,
              currency: 'SAR',
              category: 'PATIENT_REFUND',
              sourceType: 'refund',
              sourceId: randomUUID(),
              sourceKey: `refund:${randomUUID()}:paid`,
            }),
          );
          expect(shifted!.originalBusinessDate).toBe(
            todayInZone('Asia/Riyadh'),
          );
          expect(shifted!.businessDate.slice(8)).toBe('01');
          expect(shifted!.businessDate.slice(0, 7) > thisMonth).toBe(true);
        } finally {
          await ds.query(
            `DELETE FROM financial_periods WHERE "tenantId" = $1`,
            [tenantId],
          );
        }
      },
    );

    guard(
      'a replayed concurrent burst of the same source key writes ONE movement',
      async () => {
        const bank = await ds.transaction((m) =>
          ensureDefaultBank(m, tenantId, 'SAR'),
        );
        const sourceKey = `payment:${randomUUID()}:capture`;
        const results = await Promise.all(
          Array.from({ length: 8 }, () =>
            ds.transaction((m) =>
              recordTreasuryMovement(m, {
                account: bank,
                direction: 'IN',
                amountCents: 700,
                currency: 'SAR',
                category: 'GATEWAY_CAPTURE',
                sourceType: 'payment',
                sourceId: randomUUID(),
                sourceKey,
              }),
            ),
          ),
        );
        expect(results.filter((r) => r?.created).length).toBe(1);
        const [{ n }] = await ds.query(
          `SELECT count(*)::int AS n FROM treasury_movements WHERE "source_key" = $1`,
          [sourceKey],
        );
        expect(n).toBe(1);
      },
    );

    guard(
      'a movement is immutable: UPDATE and DELETE are refused by the database',
      async () => {
        const [m] = await ds.query(
          `SELECT id FROM treasury_movements WHERE "tenantId" = $1 LIMIT 1`,
          [tenantId],
        );
        await expect(
          ds.query(`UPDATE treasury_movements SET amount = 1 WHERE id = $1`, [
            m.id,
          ]),
        ).rejects.toThrow(/append-only/);
        await expect(
          ds.query(`DELETE FROM treasury_movements WHERE id = $1`, [m.id]),
        ).rejects.toThrow(/append-only/);
      },
    );
  });

  describe('balances and net cash flow', () => {
    guard(
      'net cash flow excludes transfers and the payout bank-in, and a window counts only its own dates',
      async () => {
        const t = await mkTenant('trs-cf');
        try {
          const [{ id: b }] = await ds.query(
            `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'CF','UTC',true) RETURNING id`,
            [t],
          );
          const box = await ds.transaction((m) =>
            ensureCashBox(m, t, b, 'SAR'),
          );
          const bank = await ds.transaction((m) =>
            ensureDefaultBank(m, t, 'SAR'),
          );
          const mv = (
            account: typeof box,
            direction: 'IN' | 'OUT',
            cents: number,
            category: any,
            key: string,
          ) =>
            ds.transaction((m) =>
              recordTreasuryMovement(m, {
                account,
                direction,
                amountCents: cents,
                currency: 'SAR',
                category,
                sourceType: 'adjustment',
                sourceId: randomUUID(),
                sourceKey: `${key}:${randomUUID()}`,
              }),
            );
          await mv(box, 'IN', 100_000, 'PATIENT_COLLECTION', 'a');
          await mv(box, 'OUT', 30_000, 'TRANSFER', 'b');
          await mv(bank, 'IN', 30_000, 'TRANSFER', 'c');
          await mv(bank, 'IN', 48_500, 'PAYOUT_RECEIVED', 'd');
          await mv(bank, 'OUT', 1_500, 'EXPENSE_PAYMENT', 'e');
          const today = new Date().toISOString().slice(0, 10);
          const flow = await queryNetCashFlow(ds, {
            tenantId: t,
            currency: 'SAR',
            branchIds: null,
            from: today,
            to: today,
          });
          // in: 1000.00 ; out: 15.00 ; transfers and the payout bank-in are internal moves
          expect(flow).toEqual({ in: 1000, out: 15, net: 985 });
          const none = await queryNetCashFlow(ds, {
            tenantId: t,
            currency: 'SAR',
            branchIds: null,
            from: '2020-01-01',
            to: '2020-01-02',
          });
          expect(none.net).toBe(0);
          const scoped = await queryNetCashFlow(ds, {
            tenantId: t,
            currency: 'SAR',
            branchIds: [b],
            from: today,
            to: today,
          });
          expect(scoped.net).toBe(1000); // only the cash box's movements: +1000, its transfer-out is internal
        } finally {
          const qr = ds.createQueryRunner();
          await qr.connect();
          try {
            await qr.startTransaction();
            await qr.query(`SET LOCAL session_replication_role = replica`);
            for (const sql of [
              `DELETE FROM treasury_movements WHERE "tenantId"=$1`,
              `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
              `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
              `DELETE FROM branches WHERE "tenantId"=$1`,
              `DELETE FROM tenants WHERE id=$1`,
            ]) {
              await qr.query(sql, [t]);
            }
            await qr.commitTransaction();
          } finally {
            await qr.release();
          }
        }
      },
    );
  });

  describe('treasury gauges (T064)', () => {
    guard(
      'each gauge is one aggregate across tenants and moves with seeded rows',
      async () => {
        const metrics = new FinancialMetricsService(ds, {
          kvGet: async () => null,
          kvSet: async () => undefined,
        } as never);
        const before = (await metrics.collect()).treasury;
        const bank = await ds.transaction((m) =>
          ensureDefaultBank(m, tenantId, 'SAR'),
        );
        const clearing = await ds.transaction((m) =>
          ensureClearing(m, tenantId, 'SAR'),
        );
        // an old proposed manual adjustment, a pending clearing opening and a self-approval
        await ds.query(
          `INSERT INTO treasury_adjustments ("tenantId","accountId",amount,source,status,reason,created_at)
         VALUES ($1,$2,5,'MANUAL','PROPOSED','gauge test', now() - interval '3 days')`,
          [tenantId, bank.id],
        );
        await ds.query(
          `INSERT INTO treasury_adjustments ("tenantId","accountId",amount,source,status,reason)
         VALUES ($1,$2,50,'CLEARING_OPENING','PROPOSED','gauge test')`,
          [tenantId, clearing.id],
        );
        await ds.transaction((m) =>
          recordTransition(m, tenantId, {
            entityType: 'treasury_adjustment',
            entityId: randomUUID(),
            fromStatus: 'PROPOSED',
            toStatus: 'APPROVED',
            actorId: null,
            selfApproval: true,
          }),
        );
        // A gateway payment captured 10 days ago and not paid out. The gauge takes the
        // OLDEST across tenants, so it needs an old row of its own: other specs seed
        // future-dated payments, which alone make the age negative.
        const waiting = randomUUID();
        await ds.query(
          `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
         VALUES ($1,$2,10,'SAR','PAID','tap','MANUAL', now() - interval '10 days',0,0,10)`,
          [waiting, tenantId],
        );
        const after = (await metrics.collect()).treasury;
        await ds.query(`DELETE FROM payments WHERE id = $1`, [waiting]);
        expect(
          after.adjustmentsProposedOldestAgeSeconds,
        ).toBeGreaterThanOrEqual(3 * 86_400 - 60);
        expect(after.clearingOpeningPendingCount).toBe(
          before.clearingOpeningPendingCount + 1,
        );
        expect(after.selfApprovals30d).toBe(before.selfApprovals30d + 1);
        expect(after.clearingOldestAgeSeconds).toBeGreaterThanOrEqual(
          10 * 86_400 - 60,
        );
      },
    );
  });

  describe('opening balances and the clearing opening (T056, T057)', () => {
    guard(
      'an account opening balance posts once; the second is OPENING_BALANCE_EXISTS',
      async () => {
        const bank = await ds.transaction((m) =>
          ensureDefaultBank(m, tenantId, 'SAR'),
        );
        const first = await ds.transaction((m) =>
          recordOpeningBalance(m, {
            account: bank,
            amountCents: 250_000,
            actorId: null,
          }),
        );
        expect(first.created).toBe(true);
        await expect(
          ds.transaction((m) =>
            recordOpeningBalance(m, {
              account: bank,
              amountCents: 1_000,
              actorId: null,
            }),
          ),
        ).rejects.toMatchObject({ code: ErrorCode.OPENING_BALANCE_EXISTS });
      },
    );

    guard('gateway clearing takes no user-entered opening', async () => {
      const clearing = await ds.transaction((m) =>
        ensureClearing(m, tenantId, 'SAR'),
      );
      await expect(
        ds.transaction((m) =>
          recordOpeningBalance(m, {
            account: clearing,
            amountCents: 1_000,
            actorId: null,
          }),
        ),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_STATE });
    });

    guard(
      'US7 AC8: captured 2,000 − paid out 500 − refunded 100 = a 1,400 proposal, never counted twice for a refunded paid-out payment',
      async () => {
        const t = await mkTenant('trs-clr');
        try {
          const s = await readFinanceSettings(ds.manager, t);
          const before = new Date(s.treasuryTrackingStartedAt!.getTime() - DAY);
          const mk = async (amount: number) => {
            const id = randomUUID();
            await ds.query(
              `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
             VALUES ($1,$2,$3,'SAR','PAID','tap','MANUAL',$4,0,0,$3)`,
              [id, t, amount, before],
            );
            return id;
          };
          const paidOut = await mk(500);
          const refunded = await mk(700);
          await mk(800);
          // a refunded payment that was ALSO paid out must not be subtracted again
          const paidOutRefunded = await mk(1);
          const settlement = randomUUID();
          await ds.query(
            `INSERT INTO settlements (id,"tenantId",gross_amount,fee_amount,net_amount,currency,status,paid_at,source)
           VALUES ($1,$2,501,0,501,'SAR','PAID',$3,'PROVIDER')`,
            [settlement, t, before],
          );
          await ds.query(
            `INSERT INTO settlement_items (settlement_id, payment_id) VALUES ($1,$2),($1,$3)`,
            [settlement, paidOut, paidOutRefunded],
          );
          await ds.query(
            `INSERT INTO refunds ("tenantId","paymentId",amount,status,created_at,completed_at) VALUES ($1,$2,100,'SUCCEEDED',$3,$3)`,
            [t, refunded, before],
          );
          await ds.query(
            `INSERT INTO refunds ("tenantId","paymentId",amount,status,created_at,completed_at) VALUES ($1,$2,1,'SUCCEEDED',$3,$3)`,
            [t, paidOutRefunded, before],
          );
          const calc = await proposeClearingOpening(ds.manager, t, 'SAR');
          expect(calc!.amountCents).toBe(140_000);
          expect(calc!.capturedCents).toBe(200_100);
          expect(calc!.paidOutCents).toBe(50_100);
          expect(calc!.refundedCents).toBe(10_000);
          expect(calc!.includedPaymentIds).toHaveLength(2);

          const proposal = await ds.transaction((m) =>
            createClearingOpeningProposal(m, t, 'SAR'),
          );
          expect(proposal).toMatchObject({
            amountCents: 140_000,
            created: true,
          });
          const again = await ds.transaction((m) =>
            createClearingOpeningProposal(m, t, 'SAR'),
          );
          expect(again).toMatchObject({
            adjustmentId: proposal!.adjustmentId,
            created: false,
          }); // one active proposal
          const [{ n }] = await ds.query(
            `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
            [t],
          );
          expect(n).toBe(0); // proposing posts nothing
        } finally {
          const qr = ds.createQueryRunner();
          await qr.connect();
          try {
            await qr.startTransaction();
            await qr.query(`SET LOCAL session_replication_role = replica`);
            for (const sql of [
              `DELETE FROM treasury_adjustments WHERE "tenantId"=$1`,
              `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
              `DELETE FROM settlement_items WHERE payment_id IN (SELECT id FROM payments WHERE "tenantId"=$1)`,
              `DELETE FROM settlements WHERE "tenantId"=$1`,
              `DELETE FROM refunds WHERE "tenantId"=$1`,
              `DELETE FROM payments WHERE "tenantId"=$1`,
              `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
              `DELETE FROM tenants WHERE id=$1`,
            ]) {
              await qr.query(sql, [t]);
            }
            await qr.commitTransaction();
          } finally {
            await qr.release();
          }
        }
      },
    );
  });
});
