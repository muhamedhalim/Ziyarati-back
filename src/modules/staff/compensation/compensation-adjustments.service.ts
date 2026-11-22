import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { fromCents, toCents } from '../../../common/utils/money.util';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { todayInZone } from '../../analytics/analytics.constants';
import { queryReportingTimezone } from '../../analytics/reporting-timezone.sql';
import { scheduleFinanceCacheBust } from '../../finance-periods/finance-cache-bust';
import { assertSupportedCurrency } from '../../finance-periods/finance-currency';
import { readFinanceSettings } from '../../finance-periods/finance-settings';
import { assertFinancialDateOpen } from '../../finance-periods/period-lock';
import {
  lockDoctorLedger,
  loadStaff,
  readClinicCurrency,
  ymd,
} from './compensation-core';
import type {
  CompensationAdjustmentDto,
  CompensationOpeningBalanceDto,
} from './dto/compensation.dto';

const MIN_REASON = 3;

type EntryRow = {
  id: string;
  staffId: string;
  amount: string;
  reason: string | null;
  earned_on: string | Date;
  currency: string;
  kind: string;
};

const view = (r: EntryRow) => ({
  id: r.id,
  staffId: r.staffId,
  kind: r.kind,
  amount: Number(r.amount),
  currency: r.currency.trim(),
  earnedOn: ymd(r.earned_on),
  reason: r.reason,
});

/**
 * Manual adjustments and doctor opening balances (spec 018, T098, FR-024, US7).
 * Both are APPEND-ONLY ledger entries written under the per-doctor advisory
 * lock, so concurrent writes for one doctor serialise; a mistake is corrected by
 * another adjustment, never by editing.
 */
@Injectable()
export class CompensationAdjustmentsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  /** A bonus, deduction or correction with a reason; signed, never zero. */
  async adjust(
    tenantId: string,
    dto: CompensationAdjustmentDto,
    ctx: { key: string; actorId: string | null },
  ) {
    const reason = dto.reason.trim();
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const cents = toCents(dto.amount);
    if (cents === 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'An adjustment cannot be zero',
      });
    }
    const sourceKey = `adjustment:${ctx.key}`;

    const out = await this.dataSource.transaction(async (m) => {
      const staff = await loadStaff(m, tenantId, dto.staffId);
      await lockDoctorLedger(m, tenantId, dto.staffId);

      const prior = await this.bySourceKey(m, tenantId, sourceKey);
      if (prior) {
        if (
          prior.staffId !== dto.staffId ||
          toCents(prior.amount) !== cents ||
          (prior.reason ?? '') !== reason
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { row: prior, replay: true, staffName: staff.name };
      }
      await this.assertTracked(m, tenantId);

      const tz = await queryReportingTimezone(m, tenantId);
      const today = todayInZone(tz);
      const earnedOn = dto.earnedOn ?? today;
      if (earnedOn > this.addDays(today, 1)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'The date cannot be in the future',
          publicContext: { field: 'earnedOn' },
        });
      }
      // A user-entered date in a closed month is refused (the correction belongs to the open month).
      await assertFinancialDateOpen(m, tenantId, earnedOn, 'refuse');
      const currency = assertSupportedCurrency(
        await readClinicCurrency(m, tenantId),
      );

      const [row] = (await m.query(
        `INSERT INTO "compensation_entries"
           ("tenantId", "staffId", "branchId", "kind", "amount", "currency", "earned_on",
            "snapshot", "source_key", "created_by_user_id", "reason")
         VALUES ($1, $2, NULL, 'ADJUSTMENT', $3, $4, $5::date, $6::jsonb, $7, $8, $9)
         RETURNING "id", "staffId", "amount", "reason", "earned_on", "currency", "kind"`,
        [
          tenantId,
          dto.staffId,
          fromCents(cents),
          currency,
          earnedOn,
          JSON.stringify({
            manual: true,
            computedAmount: fromCents(cents),
            currency,
          }),
          sourceKey,
          ctx.actorId,
          reason,
        ],
      )) as EntryRow[];
      scheduleFinanceCacheBust(m, tenantId);
      return { row, replay: false, staffName: staff.name };
    });

    if (!out.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: null,
        action: 'finance.compensation.adjustment',
        entityType: 'compensation_entry',
        entityId: out.row.id,
        entityLabel: out.staffName ?? 'Doctor',
        after: {
          amount: Number(out.row.amount),
          currency: out.row.currency.trim(),
        },
      });
    }
    return { ...view(out.row), replay: out.replay };
  }

  /**
   * What the clinic owes the doctor at go-live (US7). ONCE per doctor
   * (`opening:{staff}`), and only before the first month close — afterwards an
   * adjustment is the tool. Signed: a negative opening is an advance the doctor
   * already took.
   */
  async setOpening(
    tenantId: string,
    dto: CompensationOpeningBalanceDto,
    ctx: { actorId: string | null },
  ) {
    const cents = toCents(dto.amount);
    if (cents === 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'An opening balance cannot be zero',
      });
    }
    const sourceKey = `opening:${dto.staffId}`;

    const out = await this.dataSource.transaction(async (m) => {
      const staff = await loadStaff(m, tenantId, dto.staffId);
      await lockDoctorLedger(m, tenantId, dto.staffId);

      const prior = await this.bySourceKey(m, tenantId, sourceKey);
      if (prior) {
        if (toCents(prior.amount) !== cents) {
          throw new AppError(ErrorCode.OPENING_BALANCE_EXISTS, {
            publicContext: { staffId: dto.staffId },
          });
        }
        return { row: prior, replay: true, staffName: staff.name };
      }
      await this.assertTracked(m, tenantId);
      await this.assertNoClosedMonth(m, tenantId);

      const today = todayInZone(await queryReportingTimezone(m, tenantId));
      await assertFinancialDateOpen(m, tenantId, today, 'refuse');
      const currency = assertSupportedCurrency(
        await readClinicCurrency(m, tenantId),
      );
      const [row] = (await m.query(
        `INSERT INTO "compensation_entries"
           ("tenantId", "staffId", "branchId", "kind", "amount", "currency", "earned_on",
            "snapshot", "source_key", "created_by_user_id", "reason")
         VALUES ($1, $2, NULL, 'OPENING_BALANCE', $3, $4, $5::date, $6::jsonb, $7, $8, 'Opening balance')
         RETURNING "id", "staffId", "amount", "reason", "earned_on", "currency", "kind"`,
        [
          tenantId,
          dto.staffId,
          fromCents(cents),
          currency,
          today,
          JSON.stringify({
            opening: true,
            computedAmount: fromCents(cents),
            currency,
          }),
          sourceKey,
          ctx.actorId,
        ],
      )) as EntryRow[];
      scheduleFinanceCacheBust(m, tenantId);
      return { row, replay: false, staffName: staff.name };
    });

    if (!out.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: null,
        action: 'finance.compensation.opening_balance',
        entityType: 'compensation_entry',
        entityId: out.row.id,
        entityLabel: out.staffName ?? 'Doctor',
        after: {
          amount: Number(out.row.amount),
          currency: out.row.currency.trim(),
        },
      });
    }
    return { ...view(out.row), replay: out.replay };
  }

  private async bySourceKey(
    m: EntityManager,
    tenantId: string,
    sourceKey: string,
  ): Promise<EntryRow | undefined> {
    const [row] = (await m.query(
      `SELECT "id", "staffId", "amount", "reason", "earned_on", "currency", "kind"
         FROM "compensation_entries" WHERE "tenantId" = $1 AND "source_key" = $2`,
      [tenantId, sourceKey],
    )) as EntryRow[];
    return row;
  }

  private async assertTracked(
    m: EntityManager,
    tenantId: string,
  ): Promise<void> {
    const settings = await readFinanceSettings(m, tenantId);
    if (!settings.compensationTrackingStartedAt) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'Compensation tracking has not started for this clinic',
      });
    }
  }

  private async assertNoClosedMonth(
    m: EntityManager,
    tenantId: string,
  ): Promise<void> {
    const [{ closed }] = (await m.query(
      `SELECT COUNT(*)::int AS closed FROM "financial_periods"
        WHERE "tenantId" = $1 AND "status" = 'CLOSED'`,
      [tenantId],
    )) as Array<{ closed: number }>;
    if (closed > 0) {
      throw new AppError(ErrorCode.PERIOD_CLOSED, {
        message:
          'A month has already been closed: record an adjustment instead of an opening balance',
      });
    }
  }

  private addDays(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
}
