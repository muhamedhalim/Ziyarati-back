/**
 * Spec 022 (T056) — what deleting a ZiyaraBooking patient ACCOUNT does to every patient-side table.
 *
 * The counterpart of `subject-erasure.registry.ts`, which erases one clinic's record of a patient
 * (`customers`) at the clinic's request. This one is the patient deleting their own marketplace
 * account (`DELETE /patient/account`): it ends the account and removes what the account itself
 * holds, and it never touches what a clinic holds — `customers`, appointments, invoices and the
 * clinic's own consent records stay exactly as they are (the clinic is their controller).
 *
 * `patient-account-erasure.registry.spec.ts` checks the list against the real entity metadata: a new
 * table with a `patient_id` column cannot be added without a step here. Every statement takes the
 * patient id as `$1`; nothing is interpolated. Steps run in order, in one transaction.
 */

export type PatientErasureAction = 'delete' | 'scrub' | 'revoke' | 'retain';

export interface PatientErasureStep {
  /** Stable id used in logs and tests. */
  id: string;
  table: string;
  action: PatientErasureAction;
  /** The statement (`$1` = patient id). Absent for `retain`. */
  sql?: string;
  /** Why rows are kept (required for `retain` and `revoke`). */
  reason?: string;
}

export const PATIENT_ACCOUNT_ERASURE_STEPS: readonly PatientErasureStep[] = [
  {
    id: 'patient_sessions',
    table: 'patient_sessions',
    action: 'revoke',
    sql: `UPDATE "patient_sessions" SET "revoked_at" = now(), "revoke_reason" = 'account_deleted'
           WHERE "patient_id" = $1 AND "revoked_at" IS NULL`,
    reason:
      'Session rows carry a device string and a keyed address digest only; revoked so no token works again, kept as the sign-in audit trail.',
  },
  {
    id: 'patient_customer_links',
    table: 'patient_customer_links',
    action: 'revoke',
    sql: `UPDATE "patient_customer_links" SET "revoked_at" = now()
           WHERE "patient_id" = $1 AND "revoked_at" IS NULL`,
    reason:
      'Ids and times only. Revoked, so the account no longer reaches any clinic record; the clinic records themselves are untouched.',
  },
  {
    id: 'patient_dependents',
    table: 'patient_dependents',
    action: 'scrub',
    sql: `UPDATE "patient_dependents"
             SET "full_name" = 'Erased', "date_of_birth" = NULL, "gender" = NULL,
                 "national_id" = NULL, "national_id_type" = NULL, "national_id_bidx" = NULL,
                 "nationality_code" = NULL, "deleted_at" = COALESCE("deleted_at", now())
           WHERE "patient_id" = $1`,
  },
  {
    id: 'patient_favorites',
    table: 'patient_favorites',
    action: 'delete',
    sql: `DELETE FROM "patient_favorites" WHERE "patient_id" = $1`,
  },
  {
    id: 'patient_communication_preferences',
    table: 'patient_communication_preferences',
    action: 'delete',
    sql: `DELETE FROM "patient_communication_preferences" WHERE "patient_id" = $1`,
  },
  {
    id: 'patient_consent_events',
    table: 'patient_consent_events',
    action: 'retain',
    reason:
      'Evidence of consent given or withdrawn (PDPL accountability). Ids, booleans, a wording version and a time; no contact details. Points only at the erased account.',
  },
  {
    // The review belongs to the clinic's record of the visit, which the clinic keeps. Deleting the
    // account withdraws it from public view, exactly as if its author had withdrawn it, and clears
    // the link to the account.
    id: 'customer_reviews',
    table: 'customer_reviews',
    action: 'revoke',
    sql: `UPDATE "customer_reviews"
             SET "status" = CASE WHEN "status" IN ('PUBLISHED', 'PENDING_CHECK')
                                 THEN 'REMOVED_BY_PATIENT' ELSE "status" END,
                 "patient_id" = NULL, "updated_at" = now()
           WHERE "patient_id" = $1`,
    reason:
      "The rating and comment are part of the clinic's record of a completed visit; they leave the public pages and lose the link to the account.",
  },
  {
    // Last: the account row itself. Kept (soft-deleted) so the rows above still point at something;
    // every identifier is cleared, which also frees the number for a new account.
    id: 'patients',
    table: 'patients',
    action: 'scrub',
    sql: `UPDATE "patients"
             SET "email" = NULL, "phone" = NULL, "phone_e164" = NULL, "phone_verified_at" = NULL,
                 "full_name" = NULL, "date_of_birth" = NULL, "gender" = NULL,
                 "nationality_code" = NULL, "national_id" = NULL, "national_id_type" = NULL,
                 "national_id_bidx" = NULL, "preferred_locale" = NULL, "last_login_at" = NULL,
                 "status" = 'DEACTIVATED', "is_active" = false,
                 "deleted_at" = COALESCE("deleted_at", now())
           WHERE "id" = $1`,
  },
];
