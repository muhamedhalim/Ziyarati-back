import {
  PROFESSIONAL_TITLE_LABELS,
  ProfessionalTitle,
  professionalTitleLabelSql,
} from '../../entities/Staff/professional-title.enum';
import { containsPattern } from '../../common/utils/like.util';

/**
 * How a provider's professional identity is selected, filtered and shown on the
 * public and AI surfaces. Everything comes from the medical profile, never from
 * the account role; a provider without one (nurse, branch manager) has no grade
 * and no classifications.
 */

export interface ProviderClassification {
  id: string;
  name: string;
  parentName: string | null;
}

export interface ProviderIdentity {
  /** English grade label (the long-standing `title` key). */
  title: string | null;
  professionalTitle: ProfessionalTitle | null;
  professionalTitleLabel: { en: string; ar: string } | null;
  classifications: ProviderClassification[];
}

export interface ProviderRosterFilter {
  serviceIds?: readonly string[];
  /**
   * With `serviceIds`: also require each service to be EXPLICITLY assigned to the provider
   * (`staff_services`), with no "unassigned = performs everything" fallback. The public booking
   * paths (step-by-step sheet and marketplace assistant) pass it so a doctor is only ever
   * offered, kept or booked for services the clinic assigned to them.
   */
  assignedOnly?: boolean;
  professionalTitle?: ProfessionalTitle;
  /** Free text matched against classification names, e.g. "dermatology". */
  classification?: string;
}

/** The `title` and `professional_title` columns for `staff_profiles` aliased `sp`. */
export function providerIdentityColumns(sp = 'sp'): string {
  return `${professionalTitleLabelSql(sp)} AS title,
          (CASE WHEN ${sp}.is_medical_provider THEN ${sp}.professional_title::text END) AS professional_title`;
}

export function providerIdentity(
  row: Record<string, unknown>,
  classifications: ProviderClassification[] = [],
): ProviderIdentity {
  const code = (row.professional_title as ProfessionalTitle | null) ?? null;
  return {
    title: (row.title as string) ?? null,
    professionalTitle: code,
    professionalTitleLabel: code ? PROFESSIONAL_TITLE_LABELS[code] : null,
    classifications,
  };
}

/**
 * Medical providers linked to a classification whose name contains `pattern`
 * (a parameter expression), to its main, or to one of its subcategories.
 */
export function classificationNameSql(sp: string, pattern: string): string {
  return `(${sp}.is_medical_provider = true AND EXISTS (
     SELECT 1 FROM staff_service_categories cn_l
       JOIN service_categories cn_c ON cn_c.id = cn_l."categoryId" AND cn_c.deleted_at IS NULL
       JOIN service_categories cn_x ON cn_x."tenantId" = ${sp}."tenantId"
        AND cn_x.is_active = true AND cn_x.deleted_at IS NULL AND cn_x.name ILIKE ${pattern}
      WHERE cn_l."staffId" = ${sp}.id AND cn_l."tenantId" = ${sp}."tenantId"
        AND (cn_c.id = cn_x.id OR cn_c.id = cn_x."parentId" OR cn_c."parentId" = cn_x.id)))`;
}

/** `AND …` clauses for the grade / classification filters, appending to `params`. */
export function identityFilterSql(
  sp: string,
  filter: ProviderRosterFilter,
  params: unknown[],
): string {
  let sql = '';
  if (filter.professionalTitle) {
    params.push(filter.professionalTitle);
    sql += ` AND ${sp}.is_medical_provider = true AND ${sp}.professional_title::text = $${params.length}`;
  }
  const classification = filter.classification?.trim();
  if (classification) {
    params.push(containsPattern(classification));
    sql += ` AND ${classificationNameSql(sp, `$${params.length}`)}`;
  }
  return sql;
}

/** Selected classifications of the medical providers among `$1` (staff ids). */
export const CLASSIFICATIONS_FOR_STAFF_SQL = `SELECT l."staffId" AS staff_id, c.id, c.name, p.name AS parent_name
   FROM staff_service_categories l
   JOIN staff_profiles s ON s.id = l."staffId" AND s.is_medical_provider = true
   JOIN service_categories c ON c.id = l."categoryId" AND c.is_active = true AND c.deleted_at IS NULL
   LEFT JOIN service_categories p ON p.id = c."parentId"
  WHERE l."staffId" = ANY($1::uuid[])
    AND (p.id IS NULL OR (p.is_active = true AND p.deleted_at IS NULL))
  ORDER BY c.name ASC`;

/** Classification names that bookable medical providers of clinic `$1` actually hold. */
export const CLINIC_PROVIDER_CLASSIFICATIONS_SQL = `SELECT DISTINCT c.name
   FROM staff_service_categories l
   JOIN staff_profiles s ON s.id = l."staffId" AND s.is_medical_provider = true
        AND s.is_available_for_booking = true AND s.deleted_at IS NULL
   JOIN service_categories c ON c.id = l."categoryId" AND c.is_active = true AND c.deleted_at IS NULL
  WHERE l."tenantId" = $1
  ORDER BY c.name ASC LIMIT 40`;
