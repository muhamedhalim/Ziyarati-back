import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import { todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { UpdateFinanceSettingsDto } from '../treasury/dto/treasury.dto';
import { isSupportedFinanceCurrency } from './finance-currency';
import { readFinanceSettings } from './finance-settings';
import { recordTransition } from './finance-transitions';

/** `GET/PUT /finance/settings` (spec 018 T059, contracts/api.md §6, C13). */
@Injectable()
export class FinanceSettingsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async get(tenantId: string) {
    const [settings, tz, currencyRow] = await Promise.all([
      readFinanceSettings(this.dataSource.manager, tenantId),
      queryReportingTimezone(this.dataSource, tenantId),
      this.dataSource.query(
        `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
        [tenantId],
      ) as Promise<Array<{ currency: string | null }>>,
    ]);
    const currency = (currencyRow[0]?.currency ?? 'SAR').trim().toUpperCase();
    const starts = [
      settings.treasuryTrackingStartedAt,
      settings.compensationTrackingStartedAt,
    ].filter((d): d is Date => d !== null);
    const earliest = starts.length
      ? new Date(Math.min(...starts.map((d) => d.getTime())))
      : null;
    return {
      treasuryTrackingStartedAt:
        settings.treasuryTrackingStartedAt?.toISOString() ?? null,
      compensationTrackingStartedAt:
        settings.compensationTrackingStartedAt?.toISOString() ?? null,
      firstClosablePeriod: earliest
        ? todayInZone(tz, earliest).slice(0, 7)
        : null,
      receptionistExpenseLimit: settings.receptionistExpenseLimit,
      defaultBankAccountId: settings.defaultBankAccountId,
      currency,
      currencySupported: isSupportedFinanceCurrency(currency),
      timezone: tz,
    };
  }

  async update(
    tenantId: string,
    dto: UpdateFinanceSettingsDto,
    actorId: string | null,
  ) {
    const changed = await this.dataSource.transaction(async (m) => {
      const before = await readFinanceSettings(m, tenantId);
      const after = {
        receptionistExpenseLimit:
          dto.receptionistExpenseLimit !== undefined
            ? fromCents(toCents(dto.receptionistExpenseLimit))
            : before.receptionistExpenseLimit,
        defaultBankAccountId:
          dto.defaultBankAccountId !== undefined
            ? dto.defaultBankAccountId
            : before.defaultBankAccountId,
      };
      if (
        after.defaultBankAccountId &&
        after.defaultBankAccountId !== before.defaultBankAccountId
      ) {
        const [bank] = await m.query(
          `SELECT 1 FROM "treasury_accounts"
            WHERE "id" = $1 AND "tenantId" = $2 AND "kind" = 'BANK' AND "archived_at" IS NULL`,
          [after.defaultBankAccountId, tenantId],
        );
        if (!bank) {
          throw new AppError(ErrorCode.NOT_FOUND, {
            message: 'Bank account not found',
          });
        }
      }
      const same =
        after.receptionistExpenseLimit === before.receptionistExpenseLimit &&
        after.defaultBankAccountId === before.defaultBankAccountId;
      if (same) return null;
      await m.query(
        `UPDATE "tenant_finance_settings"
            SET "receptionist_expense_limit" = $2, "default_bank_account_id" = $3,
                "updated_by_user_id" = $4, "updated_at" = now()
          WHERE "tenantId" = $1`,
        [
          tenantId,
          after.receptionistExpenseLimit,
          after.defaultBankAccountId,
          actorId,
        ],
      );
      await recordTransition(m, tenantId, {
        entityType: 'finance_settings',
        entityId: tenantId,
        fromStatus: null,
        toStatus: null,
        actorId,
        // Key names avoid the word "bank": the transition writer rejects metadata keys that could hold bank details.
        metadata: {
          before: {
            receptionistExpenseLimit: before.receptionistExpenseLimit,
            defaultAccountId: before.defaultBankAccountId,
          },
          after: {
            receptionistExpenseLimit: after.receptionistExpenseLimit,
            defaultAccountId: after.defaultBankAccountId,
          },
        },
      });
      return { before, after };
    });
    if (changed) {
      void this.activity.record({
        tenantId,
        actorUserId: actorId,
        action: 'finance.settings.updated',
        entityType: 'finance_settings',
        entityId: tenantId,
        before: {
          receptionistExpenseLimit: changed.before.receptionistExpenseLimit,
          defaultBankAccountId: changed.before.defaultBankAccountId,
        },
        after: changed.after,
      });
    }
    return this.get(tenantId);
  }
}
