import type { LoggerService } from '@nestjs/common';
import type { Repository } from 'typeorm';

import type { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import type { Branch } from '../../entities/SaaS-Core/Branch';
import type { Tenant } from '../../entities/SaaS-Core/Tenant';
import type { User } from '../../entities/Auth&RBAC/User';

import { ACTIVITY_ENTITY_LABEL_MAX } from './activity-log.constants';

/**
 * The one way a row reaches `audit_logs` (architecture audit 2026-12, D-02).
 *
 * `ActivityAuditService` and every per-domain audit service (campaign,
 * notification, invoice, API key, webhook, integration, report export,
 * platform usage, platform finance) build their row here, so all of them
 * handle the actor, branch, client IP and platform scope the same way, and
 * all of them report a failed write the same way.
 *
 * It is a function over the caller's own `Repository<AuditLog>` rather than a
 * provider, so each domain service keeps its current injection and module
 * wiring; only the row shape and the failure handling are shared.
 *
 * Best-effort by design: the business action already succeeded, so a failed
 * audit write never throws. It is logged at `error` (not `warn`) with the
 * stable, alertable marker `[audit] write failed`, because an action with no
 * audit row has no accountability trail. The log line never carries the
 * metadata itself.
 */
export interface AuditWrite {
  /** Owning clinic; `null` for a platform-scope action that no tenant owns. */
  tenantId: string | null;
  /** Machine-readable, dotted, additive-only action name. */
  action: string;
  entityType: string;
  entityId?: string | null;
  /** The AUTHENTICATED actor. Omit only when there is genuinely none. */
  actorUserId?: string | null;
  branchId?: string | null;
  /** Client address of the request, when the action came from one. */
  ip?: string | null;
  /** Short, non-sensitive human label (truncated to the column width). */
  entityLabel?: string | null;
  /** Small, structured, non-sensitive prior state. */
  before?: Record<string, unknown> | null;
  /** Small, structured, non-sensitive resulting state / details. */
  after?: Record<string, unknown> | null;
}

/** The `audit_logs` row for one write; exported for adapter specs. */
export function auditRow(entry: AuditWrite): Partial<AuditLog> {
  const row: Partial<AuditLog> = {
    action: entry.action,
    entity_type: entry.entityType,
  };
  if (entry.tenantId) row.tenant = { id: entry.tenantId } as Tenant;
  if (entry.actorUserId) row.user = { id: entry.actorUserId } as User;
  if (entry.branchId) row.branch = { id: entry.branchId } as Branch;
  if (entry.entityId) row.entity_id = entry.entityId;
  if (entry.ip) row.ip_address = entry.ip;
  const label = truncateLabel(entry.entityLabel);
  if (label) row.entity_label = label;
  if (entry.before) row.old_values = entry.before;
  if (entry.after) row.new_values = entry.after;
  return row;
}

export async function writeAuditLog(
  auditLogs: Repository<AuditLog>,
  entry: AuditWrite,
  logger: Pick<LoggerService, 'error'>,
): Promise<void> {
  try {
    await auditLogs.save(auditLogs.create(auditRow(entry)));
  } catch (err) {
    logger.error(
      `[audit] write failed (action=${entry.action}, ` +
        `tenant=${entry.tenantId ?? 'platform'}, ` +
        `entity=${entry.entityType}:${entry.entityId ?? '-'}): ` +
        `${(err as Error)?.message}`,
    );
  }
}

/** Defence in depth: the column is `varchar(160)`, and a database truncation
 *  error would fail the (best-effort) write rather than shorten the label. */
function truncateLabel(label?: string | null): string | undefined {
  const trimmed = label?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > ACTIVITY_ENTITY_LABEL_MAX
    ? trimmed.slice(0, ACTIVITY_ENTITY_LABEL_MAX)
    : trimmed;
}
