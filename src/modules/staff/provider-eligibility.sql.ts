import { NON_MEDICAL_BOOKABLE_ROLES } from '../../rbac/rbac.constants';
import { offerableServiceSql } from '../services/offerable-service.filter';

/**
 * Who may be booked as a provider, and for what — as SQL, so the booking write,
 * the dashboard picker and the public / AI rosters apply one identical rule.
 *
 * `sp` is the caller's `staff_profiles` alias. `serviceIds` / `categoryId` are
 * the caller's PARAMETER expressions (`$3::uuid[]`, `$3::uuid`), never values.
 */

const NON_MEDICAL_SLUGS = NON_MEDICAL_BOOKABLE_ROLES.map((s) => `'${s}'`).join(
  ', ',
);

/**
 * Bookable at all: an enabled medical provider, or an account holding a
 * non-medical bookable role. Professional identity comes from the profile flag
 * only; a doctor or owner role alone is not enough.
 */
export function eligibleProviderSql(sp = 'sp'): string {
  return `(${sp}.is_medical_provider = true OR EXISTS (
     SELECT 1 FROM user_roles pe_ur
       JOIN roles pe_r ON pe_r.id = pe_ur."roleId"
       JOIN users pe_u ON pe_u.id = pe_ur."userId" AND pe_u."tenantId" = ${sp}."tenantId"
      WHERE pe_ur."userId" = ${sp}.user_id AND pe_r.slug IN (${NON_MEDICAL_SLUGS})))`;
}

/** Every categorised service sits in a classification the provider holds (itself, or its main). */
export function classificationCoversSql(
  sp: string,
  serviceIds: string,
): string {
  return `NOT EXISTS (
     SELECT 1 FROM services pc_s
       JOIN service_categories pc_c ON pc_c.id = pc_s."categoryId"
      WHERE pc_s."tenantId" = ${sp}."tenantId" AND pc_s.id = ANY(${serviceIds})
        AND NOT EXISTS (
          SELECT 1 FROM staff_service_categories pc_l
           WHERE pc_l."staffId" = ${sp}.id AND pc_l."tenantId" = ${sp}."tenantId"
             AND (pc_l."categoryId" = pc_c.id OR pc_l."categoryId" = pc_c."parentId")))`;
}

/**
 * Explicit configuration wins: a provider with at least one bookable assigned
 * service performs only assigned services; one with none is not restricted.
 *
 * A tick counts only while it is bookable: the service is offerable AND, when
 * categorised, sits in a classification the provider holds (the same test as
 * {@link classificationCoversSql}). A tick left behind when the classifications
 * changed (the owner card, or a doctor's edit, replaces classifications without
 * touching `staff_services`) can never be booked; counting it as configuration
 * restricted the provider to that one unbookable service, so they were offered
 * for nothing at all.
 */
export function assignedServicesCoverSql(
  sp: string,
  serviceIds: string,
): string {
  return `(NOT EXISTS (
     SELECT 1 FROM staff_services pa_l
       JOIN services pa_s ON pa_s.id = pa_l."serviceId" AND pa_s.deleted_at IS NULL
       LEFT JOIN service_categories pa_c ON pa_c.id = pa_s."categoryId"
       LEFT JOIN service_categories pa_p ON pa_p.id = pa_c."parentId"
      WHERE pa_l."staffId" = ${sp}.id AND pa_l."tenantId" = ${sp}."tenantId"
        AND ${offerableServiceSql('pa_s', 'pa_c', 'pa_p')}
        AND (pa_c.id IS NULL OR EXISTS (
          SELECT 1 FROM staff_service_categories pa_k
           WHERE pa_k."staffId" = ${sp}.id AND pa_k."tenantId" = ${sp}."tenantId"
             AND (pa_k."categoryId" = pa_c.id OR pa_k."categoryId" = pa_c."parentId"))))
   OR NOT EXISTS (
     SELECT 1 FROM unnest(${serviceIds}) AS pa_x(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM staff_services pa_v
         WHERE pa_v."staffId" = ${sp}.id AND pa_v."tenantId" = ${sp}."tenantId"
           AND pa_v."serviceId" = pa_x.id)))`;
}

/** Can perform ALL of these services. Non-medical providers are not classified. */
export function compatibleWithServicesSql(
  sp: string,
  serviceIds: string,
): string {
  return `(${sp}.is_medical_provider = false OR (
     ${classificationCoversSql(sp, serviceIds)}
     AND ${assignedServicesCoverSql(sp, serviceIds)}))`;
}

/**
 * What the clinic CONFIGURED for a provider, as the public Marketplace and booking surfaces show it:
 * the services ticked on their team-member page (`staff_services`), or, for a medical provider with
 * none ticked, the services in the classifications chosen for them when they were added.
 *
 * Narrower than {@link compatibleWithServicesSql}: an unticked uncategorised service, or a
 * non-medical provider with nothing ticked, is not configuration, so neither is ever listed (that
 * would show a doctor every clinic service). Everything it admits is also compatible, so the
 * booking write accepts it.
 */
export function configuredServicesSql(sp: string, serviceIds: string): string {
  return `(${compatibleWithServicesSql(sp, serviceIds)}
   AND NOT EXISTS (
     SELECT 1 FROM unnest(${serviceIds}) AS px_x(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM staff_services px_l
         WHERE px_l."staffId" = ${sp}.id AND px_l."tenantId" = ${sp}."tenantId"
           AND px_l."serviceId" = px_x.id)
        AND NOT (${sp}.is_medical_provider = true AND EXISTS (
          SELECT 1 FROM services px_s
           WHERE px_s.id = px_x.id AND px_s."tenantId" = ${sp}."tenantId"
             AND px_s."categoryId" IS NOT NULL))))`;
}

/**
 * Matches a classification filter: linked to it, to its main, or (for a main)
 * to any of its subcategories. Non-medical providers are not classified.
 */
export function compatibleWithCategorySql(
  sp: string,
  categoryId: string,
): string {
  return `(${sp}.is_medical_provider = false OR EXISTS (
     SELECT 1 FROM staff_service_categories pf_l
       JOIN service_categories pf_c ON pf_c.id = pf_l."categoryId" AND pf_c.deleted_at IS NULL
       JOIN service_categories pf_x ON pf_x.id = ${categoryId} AND pf_x."tenantId" = ${sp}."tenantId"
      WHERE pf_l."staffId" = ${sp}.id AND pf_l."tenantId" = ${sp}."tenantId"
        AND (pf_c.id = pf_x.id OR pf_c.id = pf_x."parentId" OR pf_c."parentId" = pf_x.id)))`;
}
