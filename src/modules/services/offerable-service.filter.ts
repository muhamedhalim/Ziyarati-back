import type {
  EntityManager,
  ObjectLiteral,
  SelectQueryBuilder,
} from 'typeorm';

/**
 * "Can this service be offered for booking?" — the single definition shared by
 * `ServiceService.available()` and the staff-services endpoints.
 *
 * A service is offerable when it is active AND its category is selected in
 * Services → Categories (`service_categories.is_active`), including its parent
 * main category when it sits in a subcategory. An uncategorised service stays
 * offerable. Expressed over the aliases the caller joined:
 *   `<s>` services, `<c>` s.category, `<p>` c.parent.
 */
export function offerableServiceSql(s = 's', c = 'c', p = 'p'): string {
  return `${s}.is_active = true AND ${categorySelectedSql(c, p)}`;
}

/** Only the CATEGORY half (no service `is_active` test) — for callers that need to tell "inactive service" from "unselected category" apart. */
export function categorySelectedSql(c = 'c', p = 'p'): string {
  return `(${c}.id IS NULL OR (${c}.is_active = true AND (${p}.id IS NULL OR ${p}.is_active = true)))`;
}

/** Join category + parent onto a services query builder aliased `s`. */
export function joinServiceCategory<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  s = 's',
): SelectQueryBuilder<T> {
  return qb.leftJoin(`${s}.category`, 'c').leftJoin('c.parent', 'p');
}

/**
 * The WRITE half of the rule (owner decision D5, 2026-12-16): of `serviceIds`,
 * the ones whose category is NOT selected, so booking can refuse them on every
 * channel — dashboard, public API, integrations, the staff and patient
 * assistants. Until D5 only the readers (catalog, discovery, the assistant's
 * lists) applied {@link categorySelectedSql}; `AppointmentService` booked any
 * active service. Same SQL fragment, so the two halves cannot drift.
 *
 * Tenant-scoped: an id of another clinic is never returned (it is reported as
 * "not found" by the caller's own tenant-scoped lookup instead).
 */
export async function servicesInUnselectedCategories(
  manager: Pick<EntityManager, 'query'>,
  tenantId: string,
  serviceIds: readonly string[],
): Promise<string[]> {
  if (serviceIds.length === 0) return [];
  const rows: { service_id?: string }[] = await manager.query(
    `SELECT s.id AS service_id
       FROM services s
       LEFT JOIN service_categories c ON c.id = s."categoryId"
       LEFT JOIN service_categories p ON p.id = c."parentId"
      WHERE s."tenantId" = $1 AND s.id = ANY($2::uuid[])
        AND NOT ${categorySelectedSql('c', 'p')}`,
    [tenantId, serviceIds],
  );
  const wanted = new Set(serviceIds);
  return rows
    .map((r) => r.service_id)
    .filter((id): id is string => !!id && wanted.has(id));
}
