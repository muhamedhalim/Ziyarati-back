import { createHash } from 'crypto';

import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { lockAccountsInOrder } from './treasury-accounts';
import { recordTreasuryMovement } from './treasury-movements';
import { accountInScope } from './treasury-query.service';
import type { TransferDto } from './dto/treasury.dto';

/** A deterministic uuid from (tenant, key): the transfer group id, so a replay finds its own movements. */
export function transferGroupIdOf(tenantId: string, key: string): string {
  const h = createHash('sha256')
    .update(`transfer:${tenantId}:${key}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Money moved between two of the clinic's own accounts (T054): two movements, one group, total unchanged. */
@Injectable()
export class TreasuryTransfersService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async transfer(
    tenantId: string,
    dto: TransferDto,
    ctx: { key: string; actorId: string | null; scope: BranchScope },
  ) {
    if (dto.fromAccountId === dto.toAccountId) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'A transfer needs two different accounts',
      });
    }
    const amountCents = toCents(dto.amount);
    const groupId = transferGroupIdOf(tenantId, ctx.key);

    const result = await this.dataSource.transaction(async (m) => {
      const accounts = await lockAccountsInOrder(m, tenantId, [
        dto.fromAccountId,
        dto.toAccountId,
      ]);
      const from = accounts.get(dto.fromAccountId)!;
      const to = accounts.get(dto.toAccountId)!;
      if (
        !accountInScope(ctx.scope, from.branchId) ||
        !accountInScope(ctx.scope, to.branchId)
      ) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Account not found',
        });
      }

      // Replay: the first movement of this group is the original answer.
      const [prior]: Array<{
        accountId: string;
        amount: string;
        direction: string;
      }> = await m.query(
        `SELECT "accountId", "amount", "direction" FROM "treasury_movements"
          WHERE "tenantId" = $1 AND "source_key" = $2`,
        [tenantId, `transfer:${groupId}:out`],
      );
      if (prior) {
        const sameRequest =
          prior.accountId === from.id && toCents(prior.amount) === amountCents;
        if (!sameRequest) throw new AppError(ErrorCode.KEY_REUSED);
        return { groupId, replay: true, from, to };
      }

      if (from.kind === 'GATEWAY_CLEARING' || to.kind === 'GATEWAY_CLEARING') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message:
            'Gateway clearing only moves through payouts, never by transfer',
        });
      }
      if (from.archivedAt || to.archivedAt) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'An archived account cannot take part in a transfer',
        });
      }
      if (from.currency !== to.currency) {
        throw new AppError(ErrorCode.CURRENCY_MISMATCH);
      }

      const common = {
        currency: from.currency,
        category: 'TRANSFER' as const,
        sourceType: 'transfer' as const,
        sourceId: groupId,
        transferGroupId: groupId,
        businessDate: dto.occurredOn,
        createdByUserId: ctx.actorId,
        reason: dto.note?.trim() || null,
        requireTracked: true,
      };
      const out = await recordTreasuryMovement(m, {
        ...common,
        account: from,
        direction: 'OUT',
        amountCents,
        sourceKey: `transfer:${groupId}:out`,
      });
      const inn = await recordTreasuryMovement(m, {
        ...common,
        account: to,
        direction: 'IN',
        amountCents,
        sourceKey: `transfer:${groupId}:in`,
      });
      return { groupId, replay: false, from, to, out, inn };
    });

    if (!result.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        action: 'finance.treasury.transfer',
        entityType: 'treasury_transfer',
        entityId: groupId,
        entityLabel: `${result.from.name} -> ${result.to.name}`,
        after: {
          amount: fromCents(amountCents),
          currency: result.from.currency,
          fromAccountId: result.from.id,
          toAccountId: result.to.id,
        },
      });
    }
    return {
      transferGroupId: groupId,
      replay: result.replay,
      fromAccountId: result.from.id,
      toAccountId: result.to.id,
      amount: fromCents(amountCents),
      currency: result.from.currency,
      occurredOn: dto.occurredOn,
    };
  }
}
