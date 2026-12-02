import { offerableServiceSql } from '../services/offerable-service.filter';

/**
 * Read-only queries behind `npm run providers:profile-report`. Every query takes
 * one parameter: a tenant id or slug, or NULL for every clinic.
 */
export const PROVIDER_REPORT_SECTIONS = [
  {
    key: 'providers_without_classifications',
    title:
      'Medical providers with NO classification (cannot be booked for a categorised service)',
  },
  {
    key: 'providers_without_schedule',
    title: 'Medical providers with no active shift at any branch',
  },
  {
    key: 'services_outside_classifications',
    title:
      'Medical providers with assigned services outside their classifications',
  },
  {
    key: 'doctors_without_profile',
    title: 'Doctor accounts without a medical provider profile',
  },
  {
    key: 'owners_without_profile',
    title:
      'Owners without a medical provider profile (informational: only needed if they give care)',
  },
  {
    key: 'owner_providers_incomplete',
    title: 'Owner providers still missing a branch assignment or a shift',
  },
] as const;

export type ProviderReportSection =
  (typeof PROVIDER_REPORT_SECTIONS)[number]['key'];

const TENANT_FILTER = `t.deleted_at IS NULL AND ($1::text IS NULL OR t.id::text = $1 OR t.slug = $1)`;

const HAS_ROLE = (slug: 'doctor' | 'owner') =>
  `EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
            WHERE ur."userId" = u.id AND r.slug = '${slug}')`;

const HAS_SHIFT = `EXISTS (SELECT 1 FROM staff_schedules ss
                          WHERE ss."staffId" = sp.id AND ss.is_active = true)`;

const HAS_BRANCH = `EXISTS (SELECT 1 FROM branch_users bu
                           WHERE bu."userId" = u.id AND bu."tenantId" = t.id)`;

function providers(
  where: string,
  detail = 'sp.professional_title::text',
): string {
  return `SELECT t.slug AS tenant_slug, sp.id AS staff_id, u.id AS user_id, u.full_name, ${detail} AS detail
    FROM staff_profiles sp
    JOIN tenants t ON t.id = sp."tenantId"
    JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL
   WHERE sp.deleted_at IS NULL AND sp.is_medical_provider = true
     AND ${TENANT_FILTER} AND ${where}
   ORDER BY t.slug, u.full_name`;
}

function accountsWithoutProfile(role: 'doctor' | 'owner'): string {
  return `SELECT t.slug AS tenant_slug, NULL::uuid AS staff_id, u.id AS user_id, u.full_name, NULL::text AS detail
    FROM users u
    JOIN tenants t ON t.id = u."tenantId"
   WHERE u.deleted_at IS NULL AND u.is_active = true AND ${TENANT_FILTER}
     AND ${HAS_ROLE(role)}
     AND NOT EXISTS (SELECT 1 FROM staff_profiles sp
                      WHERE sp.user_id = u.id AND sp.deleted_at IS NULL
                        AND sp.is_medical_provider = true)
   ORDER BY t.slug, u.full_name`;
}

/** Assigned, offerable services whose category (or its main) the provider is not linked to. */
const UNCOVERED_SERVICES = `FROM staff_services sv
      JOIN services s ON s.id = sv."serviceId" AND s.deleted_at IS NULL
      JOIN service_categories c ON c.id = s."categoryId"
      LEFT JOIN service_categories p ON p.id = c."parentId"
     WHERE sv."staffId" = sp.id AND ${offerableServiceSql('s', 'c', 'p')}
       AND NOT EXISTS (SELECT 1 FROM staff_service_categories l
                        WHERE l."staffId" = sp.id
                          AND l."categoryId" IN (c.id, c."parentId"))`;

export function providerReportSql(section: ProviderReportSection): string {
  switch (section) {
    case 'providers_without_classifications':
      return providers(
        `NOT EXISTS (SELECT 1 FROM staff_service_categories l WHERE l."staffId" = sp.id)`,
      );
    case 'providers_without_schedule':
      return providers(`NOT ${HAS_SHIFT}`);
    case 'services_outside_classifications':
      return providers(
        `EXISTS (SELECT 1 ${UNCOVERED_SERVICES})`,
        `(SELECT string_agg(s.name, ', ' ORDER BY s.name) ${UNCOVERED_SERVICES})`,
      );
    case 'doctors_without_profile':
      return accountsWithoutProfile('doctor');
    case 'owners_without_profile':
      return accountsWithoutProfile('owner');
    case 'owner_providers_incomplete':
      return providers(
        `${HAS_ROLE('owner')} AND NOT (${HAS_BRANCH} AND ${HAS_SHIFT})`,
        `CASE WHEN NOT ${HAS_BRANCH} THEN 'no branch' ELSE 'no shift' END`,
      );
  }
}
