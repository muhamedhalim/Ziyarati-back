/**
 * Seed values for the patient-portal / marketplace tables (spec 022), shared by the row-by-row integration
 * proofs (tenant offboarding, demo data reset). The generic `PgFactory` placeholders violate these tables'
 * CHECK constraints, so they get real values, and the parents that constrain their children are created
 * first. Without this the "nearly every owned table was exercised" ceiling in both proofs is exceeded as
 * soon as a feature adds a handful of constrained tables.
 */
import type { World } from './pg-factory';

export const PATIENT_PORTAL_SPECIFIC: Record<string, Record<string, unknown>> =
  {
    tracking_links: {
      target_type: 'CLINIC',
      staff_profile_id: null,
      service_id: null,
    },
    booking_attributions: { booking_surface: 'PUBLIC' },
    clinic_marketplace_listing_events: { action: 'SUBMITTED' },
    // MARKETING is the one consent type that carries a tenant (CHK_patient_consent_events_tenant).
    patient_consent_events: { source: 'PORTAL', consent_type: 'MARKETING' },
    patient_dependents: { relationship: 'SON' },
    patient_customer_links: {
      relationship: 'SELF',
      link_source: 'OTP_PHONE_MATCH',
      dependent_id: null,
    },
    patient_favorites: { target_type: 'CLINIC', staff_profile_id: null },
    review_reports: { reason: 'FAKE' },
    queue_pending_resolutions: { resolution: 'DISMISSED' },
  };

/** Parents whose own CHECKs reject a generic row (a tracking link for its visits and attributions). */
export async function seedPatientPortalParents(w: World): Promise<void> {
  await w.make('tracking_links', PATIENT_PORTAL_SPECIFIC.tracking_links);
  await w.make('patient_dependents', PATIENT_PORTAL_SPECIFIC.patient_dependents);
}
