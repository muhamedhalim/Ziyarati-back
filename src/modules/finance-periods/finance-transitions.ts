import type { EntityManager } from 'typeorm';

/**
 * In-transaction financial audit trail (spec 018, FR-086). LEAF file. Writes a
 * row to the append-only `finance_state_transitions` inside the CALLER's
 * transaction, so the audit row commits or rolls back with the action itself.
 * (`ActivityAuditService` is the post-commit, best-effort mirror — it is not
 * the authoritative trail.)
 */

export const FINANCE_TRANSITION_ENTITY_TYPES = [
  'cash_closing',
  'cash_shift',
  'treasury_adjustment',
  'compensation_payout',
  'financial_period',
  'expense',
  'compensation_agreement',
  'invoice',
  'finance_settings',
  'treasury_account',
] as const;
export type FinanceTransitionEntityType =
  (typeof FINANCE_TRANSITION_ENTITY_TYPES)[number];

export interface FinanceTransitionInput {
  entityType: FinanceTransitionEntityType;
  entityId: string;
  fromStatus: string | null;
  toStatus: string | null;
  /** NULL = the system (auto-approval, generators). */
  actorId: string | null;
  /** OD-16 / FR-066 — the approver or executor is also the originator. */
  selfApproval?: boolean;
  reason?: string | null;
  /** Identifiers, statuses and amounts only — never payee bank details or patient data. */
  metadata?: Record<string, unknown> | null;
}

/** Keys that must never appear in transition metadata (NFR-004). */
const FORBIDDEN_KEY =
  /iban|account.?number|bank|swift|phone|e-?mail|national.?id|passport|patient|customer.?name|payee|card/i;
const MAX_STRING = 200;
const MAX_DEPTH = 3;

function assertSafe(value: unknown, path: string, depth: number): void {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_STRING) {
      throw new Error(`finance transition metadata: ${path} is too long`);
    }
    return;
  }
  if (depth >= MAX_DEPTH) {
    throw new Error(
      `finance transition metadata: ${path} is nested too deeply`,
    );
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertSafe(v, `${path}[${i}]`, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(k)) {
        throw new Error(
          `finance transition metadata: key "${path}.${k}" may hold sensitive data`,
        );
      }
      assertSafe(v, `${path}.${k}`, depth + 1);
    }
    return;
  }
  throw new Error(`finance transition metadata: unsupported value at ${path}`);
}

/** Throws (a programming error, not a user error) when metadata could carry sensitive data. */
export function assertSafeTransitionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): void {
  if (metadata) assertSafe(metadata, 'metadata', 0);
}

/**
 * Appends one transition row and returns its id. One statement. `created_at` is the
 * wall clock (not the transaction start), so the several transitions one action writes
 * (for example SUBMITTED then the system APPROVED of a zero-difference cash close) keep
 * their order when the trail is read back.
 */
export async function recordTransition(
  m: EntityManager,
  tenantId: string,
  input: FinanceTransitionInput,
): Promise<string> {
  if (!FINANCE_TRANSITION_ENTITY_TYPES.includes(input.entityType)) {
    throw new Error(
      `finance transition: unknown entity type ${input.entityType}`,
    );
  }
  for (const status of [input.fromStatus, input.toStatus]) {
    if (status !== null && status.length > 24) {
      throw new Error('finance transition: status longer than 24 characters');
    }
  }
  assertSafeTransitionMetadata(input.metadata);

  const rows = (await m.query(
    `INSERT INTO "finance_state_transitions"
       ("tenantId", "entity_type", "entity_id", "from_status", "to_status",
        "actor_user_id", "self_approval", "reason", "metadata", "created_at")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, clock_timestamp())
     RETURNING "id"`,
    [
      tenantId,
      input.entityType,
      input.entityId,
      input.fromStatus,
      input.toStatus,
      input.actorId,
      input.selfApproval ?? false,
      input.reason ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
    ],
  )) as Array<{ id: string }>;
  return rows[0].id;
}
