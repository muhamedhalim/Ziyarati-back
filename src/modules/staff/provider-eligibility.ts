import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  assignedServicesCoverSql,
  classificationCoversSql,
  compatibleWithCategorySql,
  compatibleWithServicesSql,
  eligibleProviderSql,
} from './provider-eligibility.sql';

/**
 * The backend's single answer to "may this provider be booked, and for these
 * services?". Plain functions over an `EntityManager` (like the medical profile
 * rules), so a write path can run them on its own transaction.
 */

export type ProviderIncompatibility =
  | 'CLASSIFICATION_MISMATCH'
  | 'SERVICE_NOT_ASSIGNED';

const INCOMPATIBLE_MESSAGE: Record<ProviderIncompatibility, string> = {
  CLASSIFICATION_MISMATCH:
    'This provider does not hold a classification that covers the selected service(s). Choose another provider or service.',
  SERVICE_NOT_ASSIGNED:
    'This provider does not perform one or more of the selected services. Choose another provider or service.',
};

export async function isEligibleProvider(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
): Promise<boolean> {
  const rows: unknown[] = await manager.query(
    `SELECT 1 FROM staff_profiles sp
      WHERE sp.id = $1 AND sp."tenantId" = $2 AND sp.deleted_at IS NULL
        AND ${eligibleProviderSql('sp')}`,
    [staffId, tenantId],
  );
  return rows.length > 0;
}

/** Throws 422 `PROVIDER_NOT_COMPATIBLE` when a medical provider cannot perform these services. */
export async function assertProviderCompatible(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
  serviceIds: readonly string[],
): Promise<void> {
  if (!serviceIds.length) return;
  const rows: { classified: boolean; assigned: boolean }[] =
    await manager.query(
      `SELECT (sp.is_medical_provider = false OR ${classificationCoversSql('sp', '$3::uuid[]')}) AS classified,
              (sp.is_medical_provider = false OR ${assignedServicesCoverSql('sp', '$3::uuid[]')}) AS assigned
         FROM staff_profiles sp
        WHERE sp.id = $1 AND sp."tenantId" = $2`,
      [staffId, tenantId, [...serviceIds]],
    );
  const row = rows[0];
  if (!row) {
    throw new AppError(ErrorCode.NOT_FOUND, {
      message: 'Staff member not found for this clinic',
    });
  }
  let reason: ProviderIncompatibility;
  if (!row.classified) reason = 'CLASSIFICATION_MISMATCH';
  else if (!row.assigned) reason = 'SERVICE_NOT_ASSIGNED';
  else return;
  throw new AppError(ErrorCode.PROVIDER_NOT_COMPATIBLE, {
    message: INCOMPATIBLE_MESSAGE[reason],
    publicContext: { reason, staffId },
  });
}

/**
 * The subset of `serviceIds` this staff member could perform, each on its own.
 * Eligibility is not applied: it answers "which services", for a known provider.
 */
export async function compatibleServiceIds(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
  serviceIds: readonly string[],
): Promise<string[]> {
  if (!serviceIds.length) return [];
  const rows: { id: string }[] = await manager.query(
    `SELECT pe_t.id
       FROM staff_profiles sp
       CROSS JOIN unnest($3::uuid[]) AS pe_t(id)
      WHERE sp.id = $1 AND sp."tenantId" = $2
        AND ${compatibleWithServicesSql('sp', 'ARRAY[pe_t.id]')}`,
    [staffId, tenantId, [...serviceIds]],
  );
  return rows.map((r) => r.id);
}

/**
 * The subset of `serviceIds` a MEDICAL provider's classifications do not cover
 * (`classificationCoversSql`, the booking rule's first half). Such a service can
 * be ticked but never booked: the picker and the booking write refuse it with
 * `CLASSIFICATION_MISMATCH`. Empty for a non-medical provider, who is not
 * classified.
 */
export async function classificationUncoveredServiceIds(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
  serviceIds: readonly string[],
): Promise<string[]> {
  if (!serviceIds.length) return [];
  const rows: { id: string }[] = await manager.query(
    `SELECT pe_t.id
       FROM staff_profiles sp
       CROSS JOIN unnest($3::uuid[]) AS pe_t(id)
      WHERE sp.id = $1 AND sp."tenantId" = $2 AND sp.is_medical_provider = true
        AND NOT ${classificationCoversSql('sp', 'ARRAY[pe_t.id]')}`,
    [staffId, tenantId, [...serviceIds]],
  );
  return rows.map((r) => r.id);
}

/** Ids of the clinic's bookable providers, narrowed to the services / classification asked for. */
export async function findProviderIds(
  manager: EntityManager,
  tenantId: string,
  filter: { serviceIds?: readonly string[]; categoryId?: string } = {},
): Promise<string[]> {
  const params: unknown[] = [tenantId];
  const where = [
    'sp."tenantId" = $1',
    'sp.deleted_at IS NULL',
    eligibleProviderSql('sp'),
  ];
  if (filter.serviceIds?.length) {
    params.push([...filter.serviceIds]);
    where.push(compatibleWithServicesSql('sp', `$${params.length}::uuid[]`));
  }
  if (filter.categoryId) {
    params.push(filter.categoryId);
    where.push(compatibleWithCategorySql('sp', `$${params.length}::uuid`));
  }
  const rows: { id: string }[] = await manager.query(
    `SELECT sp.id FROM staff_profiles sp WHERE ${where.join(' AND ')}`,
    params,
  );
  return rows.map((r) => r.id);
}
