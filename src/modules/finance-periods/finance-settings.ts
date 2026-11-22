import type { EntityManager } from 'typeorm';

/**
 * Finance settings reader (spec 018, data-model §2.1). LEAF file: a plain
 * function over the caller's `EntityManager`, no Nest module, no import of any
 * other finance module (R1, CHK007).
 */

export interface FinanceSettings {
  tenantId: string;
  /** Treasury go-live; NULL = not released, so treasury hooks write nothing. */
  treasuryTrackingStartedAt: Date | null;
  /** Compensation go-live; NULL = not released. */
  compensationTrackingStartedAt: Date | null;
  /** Per-expense maximum for limited creators, in the clinic currency (0 = cannot create). */
  receptionistExpenseLimit: number;
  defaultBankAccountId: string | null;
  updatedAt: Date;
}

/**
 * Which capabilities have been released (their slice's migration has run).
 * A tenant created AFTER a capability's release starts tracking at its own
 * creation time; one created before it gets its start from that slice's
 * migration. Slice 3 flipped `treasury`, slice 6 flipped `compensation`.
 */
export const RELEASED_FINANCE_CAPABILITIES = {
  treasury: true,
  compensation: true,
} as const;

type SettingsRow = {
  tenantId: string;
  treasury_tracking_started_at: Date | null;
  compensation_tracking_started_at: Date | null;
  receptionist_expense_limit: string | number;
  default_bank_account_id: string | null;
  updated_at: Date;
};

const SELECT_SQL = `SELECT "tenantId", "treasury_tracking_started_at", "compensation_tracking_started_at",
       "receptionist_expense_limit", "default_bank_account_id", "updated_at"
  FROM "tenant_finance_settings" WHERE "tenantId" = $1`;

const toSettings = (r: SettingsRow): FinanceSettings => ({
  tenantId: r.tenantId,
  treasuryTrackingStartedAt: r.treasury_tracking_started_at,
  compensationTrackingStartedAt: r.compensation_tracking_started_at,
  receptionistExpenseLimit: Number(r.receptionist_expense_limit),
  defaultBankAccountId: r.default_bank_account_id,
  updatedAt: r.updated_at,
});

/**
 * The tenant's finance settings. One statement in the common case. A tenant
 * created after the foundation migration has no row yet: it is created here
 * (idempotent `ON CONFLICT DO NOTHING`, so concurrent first reads are safe),
 * with each released capability tracking from the tenant's creation time.
 */
export async function readFinanceSettings(
  m: EntityManager,
  tenantId: string,
): Promise<FinanceSettings> {
  const found = (await m.query(SELECT_SQL, [tenantId])) as SettingsRow[];
  if (found[0]) return toSettings(found[0]);

  await m.query(
    `INSERT INTO "tenant_finance_settings"
       ("tenantId", "treasury_tracking_started_at", "compensation_tracking_started_at")
     SELECT t."id",
            CASE WHEN $2::boolean THEN t."created_at" END,
            CASE WHEN $3::boolean THEN t."created_at" END
       FROM "tenants" t WHERE t."id" = $1
     ON CONFLICT ("tenantId") DO NOTHING`,
    [
      tenantId,
      RELEASED_FINANCE_CAPABILITIES.treasury,
      RELEASED_FINANCE_CAPABILITIES.compensation,
    ],
  );
  const created = (await m.query(SELECT_SQL, [tenantId])) as SettingsRow[];
  if (!created[0]) {
    // The tenant itself does not exist: surface it rather than invent settings.
    throw new Error(`finance settings: tenant ${tenantId} not found`);
  }
  return toSettings(created[0]);
}

/**
 * True when a capability is tracked at `at`: it has started (non-NULL) and the
 * event is on or after the start. Events before the start write nothing and
 * show "not tracked" (Q4, R11).
 */
export function isTrackedAt(trackingStartedAt: Date | null, at: Date): boolean {
  return (
    trackingStartedAt !== null && at.getTime() >= trackingStartedAt.getTime()
  );
}
