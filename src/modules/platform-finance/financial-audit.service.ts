import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { writeAuditLog } from '../activity-log/audit-writer';

export const FINANCIAL_AUDIT_ACTION = {
  VIEW: 'FINANCIAL_VIEW',
  EXPORT: 'FINANCIAL_EXPORT',
} as const;

/**
 * Records super-admin financial actions to the shared `audit_logs` table
 * (entity_type `marketplace_finance`). Best-effort: a logging failure never
 * blocks the read it accompanies.
 */
@Injectable()
export class FinancialAuditService {
  private readonly logger = new Logger(FinancialAuditService.name);

  constructor(
    @InjectRepository(AuditLog)
    private readonly auditLogs: Repository<AuditLog>,
  ) {}

  async record(
    action: string,
    userId?: string,
    ip?: string,
    entityId?: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await writeAuditLog(
      this.auditLogs,
      {
        tenantId: null,
        action,
        entityType: 'marketplace_finance',
        entityId,
        actorUserId: userId,
        ip,
        after: details,
      },
      this.logger,
    );
  }
}
