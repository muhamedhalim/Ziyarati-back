import { Injectable, Logger } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { normalizePersonName } from '../../common/utils/person-name.util';
import { phoneMatchDigits } from '../../common/utils/phone.util';
import type { PatientLinkRelationship } from '../../entities/Patients/PatientCustomerLink';

/** Only identity columns are ever read from `customers` — never a clinical field. */
interface MatchedCustomer {
  id: string;
  tenantId: string;
  full_name: string | null;
}

export interface LinkingResult {
  /** Live links of the patient after this run (all relationships). */
  linkedCustomers: number;
  /** Links created by this run. */
  created: number;
  /** SAME_PHONE_UNCLAIMED links upgraded to SELF by this run (the name now matches). */
  upgraded: number;
  /** Appointments reachable through the patient's live SELF / SAME_PHONE_UNCLAIMED links. */
  linkedBookings: number;
}

export const PATIENT_LINKING_EVENT = {
  LINKED: 'patient.linking.completed',
} as const;

/**
 * Spec 022, task T025 — links a verified patient to the clinic-owned `customers` rows that carry
 * the same phone number (FR-A012, data-model.md §3).
 *
 * Per clinic:
 *   - exactly one live customer with that number → `SELF`;
 *   - several (a household line) → `SELF` for those whose normalised name matches the patient's
 *     name, `SAME_PHONE_UNCLAIMED` for the rest (appointment metadata only; the patient may
 *     claim one later).
 *
 * Rules:
 *   - Exact digit match on the verified E.164 number's stored spellings only (`phoneMatchDigits`),
 *     never a prefix — another number is never linked.
 *   - Idempotent: the partial unique index makes a re-run a no-op; a re-run may only upgrade
 *     SAME_PHONE_UNCLAIMED → SELF (never downgrade, never touch DEPENDENT links).
 *   - A customer whose link this patient revoked is never re-linked automatically.
 *   - Tenant comes from the customer row, never from input. Clinic data is not modified.
 */
@Injectable()
export class PatientLinkingService {
  private readonly logger = new Logger(PatientLinkingService.name);

  constructor(private readonly dataSource: DataSource) {}

  async linkByPhone(
    patient: { id: string; phone_e164: string; full_name?: string | null },
    manager?: EntityManager,
  ): Promise<LinkingResult> {
    const run = (em: EntityManager) => this.link(em, patient);
    return manager ? run(manager) : this.dataSource.transaction(run);
  }

  private async link(
    em: EntityManager,
    patient: { id: string; phone_e164: string; full_name?: string | null },
  ): Promise<LinkingResult> {
    const variants = phoneMatchDigits(patient.phone_e164);
    let created = 0;
    let upgraded = 0;

    if (variants.length > 0) {
      const matches: MatchedCustomer[] = await em.query(
        `SELECT c."id", c."tenantId", c."full_name"
           FROM "customers" c
          WHERE regexp_replace(c."phone", '\\D', '', 'g') = ANY($1::text[])
            AND c."deleted_at" IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM "patient_customer_links" r
               WHERE r."patient_id" = $2 AND r."customerId" = c."id" AND r."revoked_at" IS NOT NULL
            )
          ORDER BY c."tenantId", c."id"`,
        [variants, patient.id],
      );

      for (const [customerId, relationship] of this.classify(
        matches,
        patient.full_name,
      )) {
        const tenantId = matches.find((m) => m.id === customerId)!.tenantId;
        const inserted: unknown[] = await em.query(
          `INSERT INTO "patient_customer_links"
             ("patient_id", "tenantId", "customerId", "relationship", "link_source", "verified_at")
           VALUES ($1, $2, $3, $4, 'OTP_PHONE_MATCH', now())
           ON CONFLICT ("patient_id", "customerId") WHERE "revoked_at" IS NULL DO NOTHING
           RETURNING "id"`,
          [patient.id, tenantId, customerId, relationship],
        );
        if (inserted.length > 0) {
          created += 1;
        } else if (relationship === 'SELF') {
          const [, count] = (await em.query(
            `UPDATE "patient_customer_links"
                SET "relationship" = 'SELF', "verified_at" = now()
              WHERE "patient_id" = $1 AND "customerId" = $2
                AND "revoked_at" IS NULL AND "relationship" = 'SAME_PHONE_UNCLAIMED'`,
            [patient.id, customerId],
          )) as [unknown, number];
          upgraded += Number(count) || 0;
        }
      }
    }

    const [counts] = (await em.query(
      `SELECT
         (SELECT count(*) FROM "patient_customer_links" l
           WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL)::int AS "linkedCustomers",
         (SELECT count(*) FROM "appointments" a
            JOIN "patient_customer_links" l ON l."customerId" = a."customerId"
           WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL
             AND l."relationship" IN ('SELF', 'SAME_PHONE_UNCLAIMED')
             AND a."deleted_at" IS NULL)::int AS "linkedBookings"`,
      [patient.id],
    )) as Array<{ linkedCustomers: number; linkedBookings: number }>;

    const result: LinkingResult = {
      linkedCustomers: Number(counts?.linkedCustomers ?? 0),
      linkedBookings: Number(counts?.linkedBookings ?? 0),
      created,
      upgraded,
    };
    this.logger.log({
      event: PATIENT_LINKING_EVENT.LINKED,
      created,
      upgraded,
      linkedCustomers: result.linkedCustomers,
      message: 'Patient linked to clinic records by phone',
    });
    return result;
  }

  /**
   * Spec 022 (T041) — the clinic record a verified patient just booked as themselves belongs to
   * their account: a `SELF` link with source `PORTAL_BOOKING`. Idempotent. An existing live
   * `SAME_PHONE_UNCLAIMED` link to that record is upgraded to `SELF` (the clinic matched it on
   * this patient's own phone and name); a live `DEPENDENT` link is never changed. Tenant and
   * customer come from the booking the server just wrote, never from input.
   */
  async linkSelfBooking(link: {
    patientId: string;
    tenantId: string;
    customerId: string;
  }): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO "patient_customer_links"
         ("patient_id", "tenantId", "customerId", "relationship", "link_source", "verified_at")
       VALUES ($1, $2, $3, 'SELF', 'PORTAL_BOOKING', now())
       ON CONFLICT ("patient_id", "customerId") WHERE "revoked_at" IS NULL
       DO UPDATE SET "relationship" = 'SELF', "verified_at" = now()
        WHERE "patient_customer_links"."relationship" = 'SAME_PHONE_UNCLAIMED'`,
      [link.patientId, link.tenantId, link.customerId],
    );
  }

  /**
   * Spec 022 (T052) — the clinic record a verified patient is booking a family member into belongs
   * to their account as that dependant's: a `DEPENDENT` link with source `PORTAL_BOOKING`.
   *
   * Written BEFORE the appointment (from the booking's customer resolver), so the portal's rule for
   * these links — show only appointments created since the link (FR-F005: a guardian never sees a
   * dependant's history made elsewhere) — includes this booking. If the booking then fails, the link
   * stays and shows nothing until the next booking.
   *
   * - A live `SAME_PHONE_UNCLAIMED` link to the record is converted (as claiming it would) and keeps
   *   its source: that record's appointments were already visible to this account.
   * - The same dependant already linked: nothing to do.
   * - The record is already this patient's own, or another dependant's: 409 — one clinic record is
   *   one person.
   */
  async linkDependentBooking(link: {
    patientId: string;
    tenantId: string;
    customerId: string;
    dependentId: string;
  }): Promise<void> {
    const written: unknown[] = await this.dataSource.query(
      `INSERT INTO "patient_customer_links"
         ("patient_id", "tenantId", "customerId", "relationship", "dependent_id", "link_source", "verified_at")
       VALUES ($1, $2, $3, 'DEPENDENT', $4, 'PORTAL_BOOKING', now())
       ON CONFLICT ("patient_id", "customerId") WHERE "revoked_at" IS NULL
       DO UPDATE SET "relationship" = 'DEPENDENT', "dependent_id" = $4, "verified_at" = now()
        WHERE "patient_customer_links"."relationship" = 'SAME_PHONE_UNCLAIMED'
       RETURNING "id"`,
      [link.patientId, link.tenantId, link.customerId, link.dependentId],
    );
    if (written.length > 0) return;

    const [current] = (await this.dataSource.query(
      `SELECT "relationship", "dependent_id" FROM "patient_customer_links"
        WHERE "patient_id" = $1 AND "customerId" = $2 AND "revoked_at" IS NULL`,
      [link.patientId, link.customerId],
    )) as Array<{ relationship: string; dependent_id: string | null }>;
    if (
      current?.relationship === 'DEPENDENT' &&
      current.dependent_id === link.dependentId
    ) {
      return;
    }
    throw new AppError(ErrorCode.CONFLICT, {
      message:
        'This clinic already has this person on file as someone else on your account.',
      publicContext: { reason: 'DEPENDENT_RECORD_CONFLICT' },
    });
  }

  /** FR-A012, per clinic. Pure; exported through the class for unit tests. */
  classify(
    matches: MatchedCustomer[],
    patientName: string | null | undefined,
  ): Map<string, PatientLinkRelationship> {
    const out = new Map<string, PatientLinkRelationship>();
    const byTenant = new Map<string, MatchedCustomer[]>();
    for (const m of matches) {
      const list = byTenant.get(m.tenantId) ?? [];
      list.push(m);
      byTenant.set(m.tenantId, list);
    }
    const wanted = normalizePersonName(patientName);
    for (const rows of byTenant.values()) {
      if (rows.length === 1) {
        out.set(rows[0].id, 'SELF');
        continue;
      }
      for (const row of rows) {
        const sameName =
          wanted.length > 0 && normalizePersonName(row.full_name) === wanted;
        out.set(row.id, sameName ? 'SELF' : 'SAME_PHONE_UNCLAIMED');
      }
    }
    return out;
  }
}
