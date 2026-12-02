import type { ServiceCategory } from '../../entities/Services/ServiceCategory';

/** Marker for a bare category name that matches several subcategories. */
export const AMBIGUOUS_CATEGORY = Symbol('ambiguous-category');

export type CategoryNameIndex = Map<
  string,
  ServiceCategory | typeof AMBIGUOUS_CATEGORY
>;

/** Lookup key for a name or a "Main / Sub" path as typed in a spreadsheet. */
export const categoryNameKey = (name: string): string =>
  name
    .trim()
    .replace(/\s*\/\s*/g, ' / ')
    .toLowerCase();

/**
 * One clinic's categories keyed by lower-cased name. Subcategories are also
 * reachable by their path "Main / Sub". A bare name resolves to the MAIN
 * category of that name when there is one, else to the single subcategory with
 * it; a bare name shared by several subcategories (the same sub can sit under
 * two mains) is ambiguous and must be written as a path.
 */
export function buildCategoryNameIndex(
  list: readonly ServiceCategory[],
): CategoryNameIndex {
  const key = categoryNameKey;
  const byId = new Map(list.map((c) => [c.id, c]));
  const out: CategoryNameIndex = new Map();

  for (const c of list) {
    if (!c.parent_id) out.set(key(c.name), c);
  }
  const subsByName = new Map<string, ServiceCategory[]>();
  for (const c of list) {
    if (!c.parent_id) continue;
    const parent = byId.get(c.parent_id);
    if (parent) out.set(`${key(parent.name)} / ${key(c.name)}`, c);
    const group = subsByName.get(key(c.name)) ?? [];
    group.push(c);
    subsByName.set(key(c.name), group);
  }
  for (const [name, subs] of subsByName) {
    if (out.has(name)) continue; // a main category of that name wins
    out.set(name, subs.length === 1 ? subs[0] : AMBIGUOUS_CATEGORY);
  }
  return out;
}
