import type { EntityManager } from 'typeorm';

import {
  configuredServicesSql,
  eligibleProviderSql,
} from '../staff/provider-eligibility.sql';

/**
 * THE branch catalogue rule — "is this service offered at this branch, at what
 * price, and can it be booked there?" (architecture audit S-04/S-06, task 2.3;
 * owner decisions D4 and D8, 2026-12-16).
 *
 * Before this file the rule had three private copies: the discovery SQL (public
 * site, both assistants), `AppointmentService.resolveBranchPrices` (the booking
 * write) and the marketplace listing-readiness check. They agreed only because
 * no production code writes `service_prices`. Each now imports its half from
 * here: the SQL fragments for the readers, {@link resolveBranchOffers} (the TS
 * twin) for the write.
 *
 * The rule ("explicit configuration wins"):
 *  - a service with AT LEAST ONE active `service_prices` row is offered ONLY at
 *    the branches that have one, at that row's price;
 *  - a service with NO active rows is offered everywhere at its own price
 *    (`effectivePriceSql` / `resolveEffectivePrice`).
 *
 * Every function takes the caller's aliases and PARAMETER expressions
 * (`$2::uuid`), never values. Tenant scoping stays with the caller's query.
 */

/** LEFT JOIN of the branch's own price row as `sp` (`branch` is a parameter expression). */
export function branchPriceJoinSql(branch: string, s = 's', sp = 'sp'): string {
  return `LEFT JOIN service_prices ${sp}
                ON ${sp}."serviceId" = ${s}.id AND ${sp}."branchId" = ${branch} AND ${sp}.is_active = true`;
}

/**
 * The service `s` is offered at the branch whose price row is joined as `sp`
 * ({@link branchPriceJoinSql}).
 */
export function branchOffersServiceSql(s = 's', sp = 'sp'): string {
  return `(
     ${sp}.id IS NOT NULL
     OR NOT EXISTS (
       SELECT 1 FROM service_prices sp2
        WHERE sp2."serviceId" = ${s}.id AND sp2.is_active = true
     )
   )`;
}

/**
 * Same rule without a join, for a branch given as an expression (`ab.id`,
 * `$2::uuid`) — used where a service is tested against many branches.
 */
export function offeredAtBranchSql(branch: string, s = 's'): string {
  return `(
     EXISTS (SELECT 1 FROM service_prices bc_pr
              WHERE bc_pr."serviceId" = ${s}.id AND bc_pr."branchId" = ${branch} AND bc_pr.is_active = true)
     OR NOT EXISTS (SELECT 1 FROM service_prices bc_pr2
                     WHERE bc_pr2."serviceId" = ${s}.id AND bc_pr2.is_active = true)
   )`;
}

/**
 * The service `s` is offered where the provider `staff` works: not restricted
 * by branch, or priced at one of their scheduled branches.
 */
export function providerBranchOffersServiceSql(s = 's', staff = 'sp'): string {
  return `(
  NOT EXISTS (
    SELECT 1 FROM service_prices pr
     WHERE pr."serviceId" = ${s}.id AND pr.is_active = true)
  OR EXISTS (
    SELECT 1 FROM service_prices pr
      JOIN staff_schedules ssc ON ssc."branchId" = pr."branchId"
       AND ssc."staffId" = ${staff}.id AND ssc.is_active = true
     WHERE pr."serviceId" = ${s}.id AND pr.is_active = true)
)`;
}

/** The category joins every catalogue query uses (`c` category, `p` its main). */
export function serviceCategoryJoinsSql(s = 's'): string {
  return `LEFT JOIN service_categories c ON c.id = ${s}."categoryId"
         LEFT JOIN service_categories p ON p.id = c."parentId"`;
}

/** Neither the category nor its main category is soft-deleted (its name must never reach a patient). */
export const LIVE_CATEGORY_SQL = `(c.id IS NULL OR c.deleted_at IS NULL)
          AND (p.id IS NULL OR p.deleted_at IS NULL)`;

// ── Bookability (D4) ────────────────────────────────────────────────────────

/**
 * Why an offered service cannot be booked at the branch right now. Listed
 * services carry `bookable: false` and one of these instead of being hidden
 * (D4), so the assistant can say why; WhatsApp's catalogue keeps only bookable
 * ones (D8: same rule, different presentation).
 *
 *  - `VARIABLE_PRICE` — the booking write refuses VARIABLE pricing.
 *  - `NO_DURATION` — no bookable time can be computed.
 *  - `NO_PROVIDER` — no bookable doctor with a shift at this branch is
 *    configured for it, so the doctor step would be empty.
 */
export const UNBOOKABLE_REASONS = [
  'VARIABLE_PRICE',
  'NO_DURATION',
  'NO_PROVIDER',
] as const;
export type UnbookableReason = (typeof UNBOOKABLE_REASONS)[number];

/**
 * A bookable provider with an active shift at `branch` is configured for `s`
 * — the predicate `listBranchDoctors(..., { configuredOnly: true })` lists.
 */
export function providerAtBranchSql(
  tenant: string,
  branch: string,
  s = 's',
): string {
  return `EXISTS (
            SELECT 1 FROM staff_profiles cat_sp
              JOIN staff_schedules cat_ss
                ON cat_ss."staffId" = cat_sp.id AND cat_ss."branchId" = ${branch} AND cat_ss.is_active = true
             WHERE cat_sp."tenantId" = ${tenant}
               AND cat_sp.deleted_at IS NULL
               AND cat_sp.is_available_for_booking = true
               AND ${eligibleProviderSql('cat_sp')}
               AND ${configuredServicesSql('cat_sp', `ARRAY[${s}.id]`)})`;
}

/**
 * The first {@link UnbookableReason} that applies to `s` at `branch`, or NULL
 * when it can be booked — one SQL expression, so a list's flag and a booking
 * catalogue's filter are the same test.
 */
export function unbookableReasonSql(
  tenant: string,
  branch: string,
  s = 's',
): string {
  return `CASE
            WHEN ${s}.pricing_type = 'VARIABLE' THEN 'VARIABLE_PRICE'
            WHEN COALESCE(${s}.duration_minutes, 0) <= 0 THEN 'NO_DURATION'
            WHEN NOT ${providerAtBranchSql(tenant, branch, s)} THEN 'NO_PROVIDER'
          END`;
}

// ── TS twin (the booking write) ─────────────────────────────────────────────

/** One active `service_prices` row. */
export interface BranchPriceRow {
  serviceId: string;
  branchId: string;
  price: string | number;
}

/** The active price rows of `serviceIds` (any branch), tenant-scoped. */
export function loadBranchPriceRows(
  manager: Pick<EntityManager, 'query'>,
  tenantId: string,
  serviceIds: readonly string[],
): Promise<BranchPriceRow[]> {
  return manager.query(
    `SELECT "serviceId", "branchId", price
       FROM service_prices
      WHERE "tenantId" = $1 AND "serviceId" = ANY($2) AND is_active = true`,
    [tenantId, serviceIds],
  );
}

/**
 * {@link branchOffersServiceSql} in TypeScript: for each service, whether it is
 * offered at `branchId` and the branch price that governs there (undefined =
 * the service's own price).
 */
export function resolveBranchOffers(
  rows: readonly BranchPriceRow[],
  serviceIds: readonly string[],
  branchId: string,
): Map<string, { offered: boolean; branchPrice?: number }> {
  const priceHere = new Map<string, number>();
  const configured = new Set<string>();
  for (const row of rows) {
    configured.add(row.serviceId);
    if (row.branchId === branchId)
      priceHere.set(row.serviceId, Number(row.price));
  }
  return new Map(
    serviceIds.map((id) => [
      id,
      {
        offered: !configured.has(id) || priceHere.has(id),
        branchPrice: priceHere.get(id),
      },
    ]),
  );
}
