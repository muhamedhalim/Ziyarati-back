import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Spec 022 (T054) — the ZiyaraBooking patient's own "appointment reminders" switch, applied at send
 * time to every clinic record linked to their account (their own and the family members they book
 * for). A patient who has never changed it has no preferences row, so nothing is skipped.
 *
 * Read-only and dependency-free (a DataSource), so the dispatcher can use it without importing the
 * patient portal.
 */
@Injectable()
export class PatientPreferenceGate {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Spec 022 (T073) — where the patient stands on service recalls (contracts/service-recall.md):
   * 'GRANTED' when a live linked account turned them on and none turned them off, 'DECLINED' when a
   * linked account has them off (an account that has saved preferences and not turned them on), and
   * 'NONE' when no account is linked or none has saved preferences — then the clinic's own recorded
   * consent decides.
   */
  async recallConsent(
    tenantId: string,
    customerId: string,
  ): Promise<'GRANTED' | 'DECLINED' | 'NONE'> {
    const rows = (await this.dataSource.query(
      `SELECT bool_or(p."service_recalls") AS "on", bool_or(NOT p."service_recalls") AS "off"
         FROM "patient_customer_links" l
         JOIN "patients" pt ON pt."id" = l."patient_id" AND pt."deleted_at" IS NULL
         JOIN "patient_communication_preferences" p ON p."patient_id" = l."patient_id"
        WHERE l."tenantId" = $1 AND l."customerId" = $2 AND l."revoked_at" IS NULL
          AND l."relationship" IN ('SELF', 'DEPENDENT')`,
      [tenantId, customerId],
    )) as Array<{ on: boolean | null; off: boolean | null }>;
    const row = rows[0];
    if (row?.off) return 'DECLINED';
    return row?.on ? 'GRANTED' : 'NONE';
  }

  /** True when a live account linked to this clinic record turned appointment reminders off. */
  async declinesReminders(
    tenantId: string,
    customerId: string,
  ): Promise<boolean> {
    const rows = (await this.dataSource.query(
      `SELECT 1
         FROM "patient_customer_links" l
         JOIN "patients" pt ON pt."id" = l."patient_id" AND pt."deleted_at" IS NULL
         JOIN "patient_communication_preferences" p ON p."patient_id" = l."patient_id"
        WHERE l."tenantId" = $1 AND l."customerId" = $2 AND l."revoked_at" IS NULL
          AND l."relationship" IN ('SELF', 'DEPENDENT')
          AND p."appointment_reminders" = false
        LIMIT 1`,
      [tenantId, customerId],
    )) as unknown[];
    return rows.length > 0;
  }
}
