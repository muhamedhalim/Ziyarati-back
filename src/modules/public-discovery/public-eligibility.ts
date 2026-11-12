/**
 * The clinic is NOT locked: it has operational platform access (subscription audit 2026-11-11, SUB-18).
 *
 * One SQL fragment for every anonymous query that offers a clinic to a patient - search, listings,
 * clinic pages, booking, the AI assistants. A clinic that is locked (trial ended, subscription lapsed)
 * must not be offered, because the patient could pick it and only then fail at confirmation.
 * Requires the caller to alias `tenants` as `t`. The table behind it is `public_discovery_locked`,
 * derived from the real access decision by `PublicDiscoveryAccessService` - never from rules
 * restated in SQL. A deny list: a clinic nobody has judged yet is offered (see the migration).
 */
export const CLINIC_HAS_PLATFORM_ACCESS = `NOT EXISTS (
     SELECT 1 FROM public_discovery_locked pdl WHERE pdl.tenant_id = t.id
   )`;
