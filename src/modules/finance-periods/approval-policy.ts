import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

/**
 * Segregation of duties for financial approvals (spec 018, FR-066, OD-16).
 * LEAF file: imported by treasury and compensation, imports nothing from them.
 *
 * A user may approve or execute something they themselves submitted, proposed
 * or requested ONLY when no OTHER active user of the clinic holds the
 * permission that approval needs. Otherwise another approver must act (403
 * `SELF_APPROVAL_NOT_ALLOWED`).
 *
 * Never self-approvals (no check, no flag): rejections (never call this), and
 * anything whose creator is the system (`creatorId` null — OD-5 auto-approval,
 * the OD-11 clearing opening proposal).
 */
export interface ApprovalDecision {
  /** True when the actor approved their own item; the caller records it (transition + activity). */
  selfApproval: boolean;
}

export async function assertApprovalAllowed(
  m: EntityManager,
  tenantId: string,
  actorId: string,
  creatorId: string | null,
  permission: string,
): Promise<ApprovalDecision> {
  if (creatorId === null || creatorId !== actorId) {
    return { selfApproval: false };
  }

  // "Holds the permission" is the same effective-permission source the
  // PermissionsGuard uses: user → role → role_permissions → permission.
  // Deactivated and soft-deleted users do not count. One statement.
  const rows = (await m.query(
    `SELECT COUNT(DISTINCT u."id")::int AS holders
       FROM "users" u
       JOIN "user_roles" ur ON ur."userId" = u."id"
       JOIN "role_permissions" rp ON rp."roleId" = ur."roleId"
       JOIN "permissions" p ON p."id" = rp."permissionId"
      WHERE u."tenantId" = $1
        AND u."is_active" = true
        AND u."deleted_at" IS NULL
        AND u."id" <> $2
        AND p."slug" = $3`,
    [tenantId, actorId, permission],
  )) as Array<{ holders: number }>;

  if (Number(rows[0]?.holders ?? 0) > 0) {
    throw new AppError(ErrorCode.SELF_APPROVAL_NOT_ALLOWED, {
      publicContext: { permission },
    });
  }
  return { selfApproval: true };
}
