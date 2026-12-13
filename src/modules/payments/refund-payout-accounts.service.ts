import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import {
  isTrackedAt,
  readFinanceSettings,
} from '../finance-periods/finance-settings';
import { isSupportedFinanceCurrency } from '../finance-periods/finance-currency';
import {
  ensureCashBox,
  ensureDefaultBank,
} from '../treasury/treasury-accounts';
import { assertPaymentInScope } from './payment-branch-scope';

export interface RefundPayoutAccount {
  id: string;
  kind: 'BANK' | 'CASH_BOX';
  name: string;
  branchName: string | null;
}

/**
 * The choices behind "Pay the refund from". Anyone who may refund must be able
 * to name an account, including a front desk without `treasury.read`, so this
 * returns names only: no balances, no bank details.
 */
@Injectable()
export class RefundPayoutAccountsService {
  constructor(private readonly dataSource: DataSource) {}

  async list(
    tenantId: string,
    paymentId: string,
    scope: BranchScope,
  ): Promise<{ currency: string; accounts: RefundPayoutAccount[] }> {
    await assertPaymentInScope(this.dataSource, tenantId, paymentId, scope);
    return this.dataSource.transaction(async (m) => {
      const [payment]: Array<{ currency: string; branchId: string | null }> =
        await m.query(
          `SELECT p."currency", COALESCE(p."branchId", a."branchId") AS "branchId"
             FROM "payments" p
             LEFT JOIN "appointments" a ON a."id" = p."appointmentId"
            WHERE p."id" = $1 AND p."tenantId" = $2 AND p."deleted_at" IS NULL`,
          [paymentId, tenantId],
        );
      if (!payment) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Payment not found',
        });
      }
      const currency = payment.currency.trim().toUpperCase();
      const settings = await readFinanceSettings(m, tenantId);
      if (
        !isTrackedAt(settings.treasuryTrackingStartedAt, new Date()) ||
        !isSupportedFinanceCurrency(currency)
      ) {
        return { currency, accounts: [] };
      }
      // Money taken before tracking started has no account yet: offer the same
      // system accounts a payment taken today would have created.
      await ensureDefaultBank(m, tenantId, currency);
      if (payment.branchId) {
        await ensureCashBox(m, tenantId, payment.branchId, currency);
      }
      const accounts: RefundPayoutAccount[] = await m.query(
        `SELECT a."id", a."kind", a."name", b."name" AS "branchName"
           FROM "treasury_accounts" a
           LEFT JOIN "branches" b ON b."id" = a."branchId"
          WHERE a."tenantId" = $1 AND a."currency" = $2
            AND a."kind" IN ('BANK', 'CASH_BOX') AND a."archived_at" IS NULL
            AND ($3::uuid[] IS NULL OR a."branchId" IS NULL OR a."branchId" = ANY($3::uuid[]))
          ORDER BY a."kind", a."name", a."id"`,
        [tenantId, currency, scope.branchIds],
      );
      return { currency, accounts };
    });
  }
}
