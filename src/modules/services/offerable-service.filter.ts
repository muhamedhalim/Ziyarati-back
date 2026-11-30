import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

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
