import { effectivePriceSql } from '../services/service-pricing';
import { categorySelectedSql } from '../services/offerable-service.filter';
import {
  branchPriceJoinSql,
  inMainCategorySql,
  limitedToBranchesSql,
  LIVE_CATEGORY_SQL,
  UNCATEGORIZED_CATEGORY_ID,
  UNCATEGORIZED_SERVICE_SQL,
  UnbookableReason,
  unbookableReasonSql,
} from '../services/branch-catalog';
import { holidayAppliesOn } from '../scheduling/holiday.service';
import { BranchHoursRow, branchWeek } from '../scheduling/branch-hours';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { AvailabilityService } from '../scheduling/availability.service';
import {
  CLINIC_HAS_PLATFORM_ACCESS,
  onlineBookingUnavailable,
} from './public-eligibility';

import { PLATFORM_TIME_ZONE, zonedYmd } from '../scheduling/timezone.util';
import {
  CLASSIFICATIONS_FOR_STAFF_SQL,
  CLINIC_PROVIDER_CLASSIFICATIONS_SQL,
  identityFilterSql,
  providerIdentity,
  providerIdentityColumns,
  type ProviderClassification,
  type ProviderRosterFilter,
} from './provider-projection';
import {
  compatibleWithServicesSql,
  eligibleProviderSql,
  configuredServicesSql,
} from '../staff/provider-eligibility.sql';
import { compatibleServiceIds } from '../staff/provider-eligibility';
import {
  n,
  WEEKDAYS,
  eligibleClinic,
  BRANCH_OFFERS_SERVICE,
  SERVICE_CATEGORY_JOINS,
  TENANT_SERVICES_FROM,
  TENANT_DOCTORS_FROM,
  CatalogNames,
  queryCatalogNames,
  CLOSURE_WINDOW_DAYS,
  MAX_CLOSURES,
  MAX_BRANCH_SPECIALTIES,
  MAX_BRANCH_INSURERS,
  INSURER_FETCH_LIMIT,
  LIVE_INSURER_LINKS_FROM,
  ACTIVE_BRANCH_IDS,
  blankSql,
  bookingPolicies,
  bilingual,
} from './public-discovery.shared';

/** Bound on the categorised list: far above any real branch, so it never cuts one. */
const MAX_CATEGORISED_SERVICES = 1000;

/**
 * Facts about ONE clinic: its branches' hours, closures and insurers, its
 * services and doctors per branch, doctor schedules and public availability.
 * The backbone the AI tools and public booking read (audit P-02).
 *
 * Part of `PublicDiscoveryService`, moved out verbatim: the service builds one
 * instance and delegates, so its constructor and public API are unchanged.
 */
export class ClinicFactsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly availability: AvailabilityService,
  ) {}

  /**
   * Services actually offered AT a branch, at that branch's price.
   *
   * `tenantId` is the caller's already-resolved clinic (from
   * `PublicBookingContextService`), never a caller-supplied value.
   *
   * F-09: `description` is now selected and returned — previously the column
   * existed (used by the Marketplace projections) but no AI-reachable tool
   * ever read it, so the assistant could never answer "what does this service
   * involve?" beyond the bare name.
   *
   * `byCategory` (the booking sheet, which asks for the main category first) adds
   * `mainCategory` to every row and orders by it. The main category is the one
   * `listBranchBookableCatalog` uses: the parent when the service sits in a
   * subcategory, the category itself when it sits in a main one, null when the
   * clinic never categorised it. A row carries exactly one, so a service can
   * never appear under two categories. This list is complete, not the first 50 by
   * name: a cut would silently empty whole categories. The assistants do not ask
   * for it, so their tool payload is unchanged.
   *
   * `bookableOnly` keeps only the rows `unbookableReasonSql` clears — the
   * booking sheet offers nothing the selection would refuse (an unbookable row
   * there was a 422 `NO_PROVIDER` waiting to happen). `mainCategoryId` keeps the
   * services under one main category (its own and its subcategories'), or the
   * uncategorised ones for {@link UNCATEGORIZED_CATEGORY_ID}; both are filters
   * in SQL, never in the client.
   */
  async listBranchServices(
    tenantId: string,
    branchId: string,
    opts: {
      staffId?: string;
      serviceIds?: string[];
      byCategory?: boolean;
      bookableOnly?: boolean;
      mainCategoryId?: string;
    } = {},
  ): Promise<
    {
      id: string;
      name: string;
      description: string | null;
      durationMinutes: number;
      price: number | null;
      pricingType: string;
      /** D4: false when it cannot be booked here now; `unbookableReason` says why. */
      bookable: boolean;
      unbookableReason: UnbookableReason | null;
      /** Only with `byCategory`. */
      mainCategory?: { id: string; name: string } | null;
      /** Only with `byCategory`: the subcategory inside `mainCategory`, null when in the main itself. */
      subcategory?: { id: string; name: string } | null;
    }[]
  > {
    const params: unknown[] = [tenantId, branchId];
    let doctorScope = '';
    if (opts.staffId) {
      // A selected doctor narrows the list to what the clinic configured for them (see
      // `configuredServicesSql`) — never every branch service as a fallback. They must also be a
      // bookable provider of THIS clinic.
      params.push(opts.staffId);
      const staff = `$${params.length}::uuid`;
      doctorScope = `
          AND EXISTS (
            SELECT 1 FROM staff_profiles ds_sp
             WHERE ds_sp.id = ${staff} AND ds_sp."tenantId" = s."tenantId"
               AND ds_sp.deleted_at IS NULL
               AND ds_sp.is_available_for_booking = true
               AND ${eligibleProviderSql('ds_sp')}
               AND ${configuredServicesSql('ds_sp', 'ARRAY[s.id]')})`;
    }
    // An exact lookup (validating a selection) is never cut by the list cap.
    let idScope = '';
    if (opts.serviceIds) {
      params.push(opts.serviceIds);
      idScope = `
          AND s.id = ANY($${params.length}::uuid[])`;
    }
    let categoryScope = '';
    if (opts.mainCategoryId === UNCATEGORIZED_CATEGORY_ID) {
      categoryScope = `
          AND ${UNCATEGORIZED_SERVICE_SQL}`;
    } else if (opts.mainCategoryId) {
      params.push(opts.mainCategoryId);
      categoryScope = `
          AND ${inMainCategorySql(`$${params.length}::uuid`)}`;
    }
    const bookableScope = opts.bookableOnly
      ? `
          AND (${unbookableReasonSql('$1', '$2::uuid')}) IS NULL`
      : '';
    const listLimit = opts.byCategory
      ? MAX_CATEGORISED_SERVICES
      : opts.serviceIds
        ? 200
        : 50;
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes,
              COALESCE(sp.price, ${effectivePriceSql('s')}) AS price,
              s.pricing_type,
              ${unbookableReasonSql('$1', '$2::uuid')} AS unbookable_reason,
              COALESCE(p.id, c.id) AS main_category_id,
              COALESCE(p.name, c.name) AS main_category_name,
              COALESCE(p.sort_order, c.sort_order) AS main_category_sort,
              CASE WHEN p.id IS NOT NULL THEN c.id END AS subcategory_id,
              CASE WHEN p.id IS NOT NULL THEN c.name END AS subcategory_name
         FROM services s
         ${branchPriceJoinSql('$2')}
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1
          AND s.is_active = true
          AND s.deleted_at IS NULL
          AND ${categorySelectedSql()}
          AND ${LIVE_CATEGORY_SQL}
          AND ${BRANCH_OFFERS_SERVICE}${doctorScope}${idScope}${categoryScope}${bookableScope}
        ORDER BY ${
          opts.byCategory
            ? 'main_category_sort NULLS LAST, main_category_name NULLS LAST, main_category_id, subcategory_name NULLS FIRST, '
            : ''
        }s.name LIMIT ${listLimit}`,
      params,
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      durationMinutes: n(r.duration_minutes),
      price: r.price == null ? null : n(r.price),
      pricingType: r.pricing_type as string,
      bookable: r.unbookable_reason == null,
      unbookableReason: (r.unbookable_reason as UnbookableReason) ?? null,
      ...(opts.byCategory
        ? {
            mainCategory: r.main_category_id
              ? {
                  id: r.main_category_id as string,
                  name: r.main_category_name as string,
                }
              : null,
            subcategory: r.subcategory_id
              ? {
                  id: r.subcategory_id as string,
                  name: r.subcategory_name as string,
                }
              : null,
          }
        : {}),
    }));
  }

  /**
   * The BOOKABLE catalogue of a branch, grouped by MAIN category — what the
   * WhatsApp booking state machine offers at its category and service steps.
   *
   * A service is listed only when the booking write would accept it right now
   * with at least one doctor of this branch, using the predicates the rest of
   * this service already applies (nothing here is a second rule):
   *  - offered at the branch (`BRANCH_OFFERS_SERVICE`, the branch price wins);
   *  - its category (and that category's main) is selected by the clinic
   *    (`categorySelectedSql`, same as `listBranchServices`);
   *  - fixed price — a VARIABLE service is refused by `AppointmentsService`
   *    (`VARIABLE_PRICING_UNSUPPORTED`), so offering it would only fail later;
   *  - a real duration — without one no bookable time can be computed;
   *  - not under a soft-deleted category (its name must never reach a patient);
   *  - at least one doctor with an active shift at THIS branch who is
   *    bookable and CONFIGURED for it — the exact `listBranchDoctors(...,
   *    { configuredOnly: true })` predicate the doctor step then lists, so a
   *    category or service is never shown that leads to an empty doctor list.
   *
   * `mainCategoryId` is the parent when the service sits in a subcategory, the
   * category itself when it sits in a main one, and `null` for a service the
   * clinic never categorised. `tenantId` is always the caller's own clinic.
   */
  async listBranchBookableCatalog(
    tenantId: string,
    branchId: string,
  ): Promise<
    {
      id: string;
      name: string;
      description: string | null;
      durationMinutes: number;
      price: number | null;
      mainCategoryId: string | null;
      mainCategoryName: string | null;
      subcategoryName: string | null;
    }[]
  > {
    // D8: the SAME filters and bookability test `listBranchServices` flags
    // with (D4); this catalogue keeps only the bookable rows, because the
    // WhatsApp steps offer nothing a patient could not book.
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes,
              COALESCE(sp.price, ${effectivePriceSql('s')}) AS price,
              COALESCE(p.id, c.id) AS main_category_id,
              COALESCE(p.name, c.name) AS main_category_name,
              COALESCE(p.sort_order, c.sort_order) AS main_category_sort,
              CASE WHEN p.id IS NOT NULL THEN c.name END AS subcategory_name
         FROM services s
         ${branchPriceJoinSql('$2')}
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1
          AND s.is_active = true
          AND s.deleted_at IS NULL
          AND ${categorySelectedSql()}
          AND ${LIVE_CATEGORY_SQL}
          AND ${BRANCH_OFFERS_SERVICE}
          AND (${unbookableReasonSql('$1', '$2')}) IS NULL
        ORDER BY main_category_sort NULLS LAST, main_category_name NULLS LAST, s.name
        LIMIT 200`,
      [tenantId, branchId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      durationMinutes: n(r.duration_minutes),
      price: r.price == null ? null : n(r.price),
      mainCategoryId: (r.main_category_id as string) ?? null,
      mainCategoryName: (r.main_category_name as string) ?? null,
      subcategoryName: (r.subcategory_name as string) ?? null,
    }));
  }

  /**
   * THE length of one booking for a set of selected services at a branch — the
   * size every offered slot must have, because it is exactly the window
   * `AppointmentsService.create` will write (`computeWindowAndTotal` sums the
   * same `services.duration_minutes`).
   *
   * One resolver for every channel. It replaces two private copies (the AI
   * dispatcher's `selectedServiceMinutes` and the REST flow's
   * `selectedMinutes`) that both looked the ids up in `listBranchServices` —
   * a list capped at 50 rows and filtered to publicly-categorised services, so
   * a selected service outside that list silently counted as 0 minutes and the
   * slot list fell back to raw open windows.
   *
   * Applies the booking write's own rules, as data instead of exceptions:
   *  - `notOfferedAtBranch`: inactive/unknown, or branch-priced elsewhere only
   *    (`loadServices` → `resolveBranchPrices`);
   *  - `notOfferedByDoctor`: the provider cannot perform it
   *    (`assertProviderCompatible`), checked only when `staffId` is given.
   */
  async serviceSelection(
    tenantId: string,
    branchId: string,
    serviceIds: readonly string[],
    opts: { staffId?: string } = {},
  ): Promise<{
    minutes: number;
    notOfferedAtBranch: string[];
    notOfferedByDoctor: string[];
  }> {
    const ids = [...new Set(serviceIds)];
    if (ids.length === 0) {
      return { minutes: 0, notOfferedAtBranch: [], notOfferedByDoctor: [] };
    }
    const rows: { id: string; duration_minutes: unknown }[] =
      await this.dataSource.query(
        `SELECT s.id, s.duration_minutes
           FROM services s
           ${branchPriceJoinSql('$2')}
          WHERE s."tenantId" = $1
            AND s.id = ANY($3::uuid[])
            AND s.is_active = true
            AND s.deleted_at IS NULL
            AND ${BRANCH_OFFERS_SERVICE}`,
        [tenantId, branchId, ids],
      );
    const minutesById = new Map(rows.map((r) => [r.id, n(r.duration_minutes)]));
    const offered = ids.filter((id) => minutesById.has(id));
    const compatible = opts.staffId
      ? new Set(
          await compatibleServiceIds(
            this.dataSource.manager,
            tenantId,
            opts.staffId,
            offered,
          ),
        )
      : null;
    return {
      minutes: ids.reduce((sum, id) => sum + (minutesById.get(id) ?? 0), 0),
      notOfferedAtBranch: ids.filter((id) => !minutesById.has(id)),
      notOfferedByDoctor: compatible
        ? offered.filter((id) => !compatible.has(id))
        : [],
    };
  }

  /**
   * Doctors who actually work AT a branch (D2): a doctor is bookable there iff
   * they hold an ACTIVE `staff_schedules` row for that branch. That table
   * already carried `branchId`; it was consulted only deep inside availability
   * computation, where it failed OPEN — so a doctor from another branch (or one
   * with no schedule at all) was bookable anywhere in the clinic.
   *
   * F-09: `bio` and `specialties` are now selected and returned — the columns
   * already exist (used by the Marketplace `doctorDetail()`/`searchDoctors()`
   * projections) but no AI-reachable tool ever read them, so a "what does Dr.
   * X specialize in?" question had no honest answer beyond "not available".
   */
  async listBranchDoctors(
    tenantId: string,
    branchId: string,
    filter: ProviderRosterFilter = {},
  ) {
    const params: unknown[] = [tenantId, branchId];
    let where = '';
    if (filter.serviceIds?.length) {
      params.push([...filter.serviceIds]);
      const ids = `$${params.length}::uuid[]`;
      const rule = filter.configuredOnly
        ? configuredServicesSql
        : compatibleWithServicesSql;
      where += ` AND ${rule('sp', ids)}`;
    }
    where += identityFilterSql('sp', filter, params);
    const rows = await this.dataSource.query(
      `SELECT DISTINCT sp.id, COALESCE(u.full_name, 'Doctor') AS name, ${providerIdentityColumns('sp')}, sp.bio
         FROM staff_profiles sp
         JOIN staff_schedules ss
           ON ss."staffId" = sp.id AND ss."branchId" = $2 AND ss.is_active = true
         LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
        WHERE sp."tenantId" = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}${where}
        ORDER BY name LIMIT 50`,
      params,
    );
    return this.toRoster(rows);
  }

  /** Classification names the clinic's providers hold, for a filter that matched nobody. */
  async listProviderClassificationNames(tenantId: string): Promise<string[]> {
    const rows: { name: string }[] = await this.dataSource.query(
      CLINIC_PROVIDER_CLASSIFICATIONS_SQL,
      [tenantId],
    );
    return rows.map((r) => r.name);
  }

  private async toRoster(rows: Record<string, unknown>[]) {
    const ids = rows.map((r) => r.id as string);
    const [specialties, classifications] = await Promise.all([
      this.specialtiesForStaff(ids),
      this.classificationsForStaff(ids),
    ]);
    return rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      ...providerIdentity(r, classifications.get(r.id as string)),
      bio: (r.bio as string) ?? null,
      specialties: specialties.get(r.id as string) ?? [],
    }));
  }

  /**
   * F-24: every doctor bookable at ANY of this tenant's own active branches,
   * deduped by id. Own-clinic (authenticated) use only — `tenantId` is
   * `ctx.tenantId`, never caller-supplied.
   *
   * THE BUG THIS FIXES. `list_clinic_doctors` required a `branchId`, so a
   * multi-branch clinic's WhatsApp turn had to ask "which branch?" before it
   * could answer even a generic "who are your doctors?" — a question that
   * does not need a branch at all. This is a PREVIEW across the whole clinic,
   * the same relationship `clinicDetail()`'s clinic-level lists have to
   * `listBranchDoctors()`; booking still resolves the branch-scoped roster.
   */
  async listTenantDoctors(tenantId: string, filter: ProviderRosterFilter = {}) {
    const params: unknown[] = [tenantId];
    const where = identityFilterSql('sp', filter, params);
    const rows = await this.dataSource.query(
      `SELECT DISTINCT sp.id, COALESCE(u.full_name, 'Doctor') AS name, ${providerIdentityColumns('sp')}, sp.bio
         ${TENANT_DOCTORS_FROM}${where}
        ORDER BY name LIMIT 50`,
      params,
    );
    return this.toRoster(rows);
  }

  /**
   * Id and current name of EVERY service and doctor the lists above would offer
   * (no preview limit): what a clinic's knowledge notes may be attached to.
   * Own-clinic use only — `tenantId` is the authenticated clinic's.
   */
  async catalogNames(tenantId: string): Promise<CatalogNames> {
    return queryCatalogNames(this.dataSource, tenantId);
  }

  /**
   * What the assistant can currently read from a clinic's own records, as
   * counts and gaps — never the records. Built on the same predicates as the
   * lists and `branchInfo` above, so it cannot promise more than the assistant
   * sees. Own-clinic use only — `tenantId` is the authenticated clinic's.
   */
  async clinicDataSummary(tenantId: string) {
    const first = async (sql: string): Promise<Record<string, unknown>> =>
      (
        (await this.dataSource.query(sql, [tenantId])) as Record<
          string,
          unknown
        >[]
      )[0] ?? {};
    const [services, doctors, branches, specialties, insurers, clinic] =
      await Promise.all([
        // "No price" means there is none to quote anywhere — not "free".
        first(
          `SELECT count(*)::int AS total,
                  (count(*) FILTER (WHERE ${blankSql('s.description')}))::int AS no_description,
                  (count(*) FILTER (WHERE ${effectivePriceSql('s')} IS NULL
                     AND NOT EXISTS (
                       SELECT 1 FROM service_prices pr
                        WHERE pr."serviceId" = s.id AND pr.is_active = true
                          AND pr.price IS NOT NULL
                          AND pr."branchId" IN (${ACTIVE_BRANCH_IDS})
                     )))::int AS no_price
             ${TENANT_SERVICES_FROM}`,
        ),
        first(
          `SELECT count(DISTINCT sp.id)::int AS total,
                  (count(DISTINCT sp.id) FILTER (WHERE ${blankSql('sp.bio')}))::int AS no_bio
             ${TENANT_DOCTORS_FROM}`,
        ),
        first(
          `SELECT count(*)::int AS total,
                  (count(*) FILTER (WHERE NOT EXISTS (
                     SELECT 1 FROM working_hours wh
                      WHERE wh."branchId" = b.id AND wh."tenantId" = b."tenantId"
                  )))::int AS no_hours
             FROM branches b
            WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL`,
        ),
        first(
          `SELECT count(*)::int AS total
             FROM tenant_specialties ts
             JOIN specialties s ON s.id = ts."specialtyId" AND s.is_active = true
            WHERE ts."tenantId" = $1::uuid`,
        ),
        first(
          `SELECT count(DISTINCT (py.name_en, py.name_ar))::int AS total
             ${LIVE_INSURER_LINKS_FROM}
              AND (pp."branchId" IS NULL OR pp."branchId" IN (${ACTIVE_BRANCH_IDS}))`,
        ),
        first(
          `SELECT t.default_timezone, ts.cancellation_hours, ts.payment_required,
                  ts.self_cancellation_enabled, ts.self_reschedule_enabled
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.id = $1::uuid`,
        ),
      ]);
    const closures = await this.upcomingClosures(
      tenantId,
      (clinic.default_timezone as string) || PLATFORM_TIME_ZONE,
    );
    return {
      services: {
        total: n(services.total),
        missingDescription: n(services.no_description),
        missingPrice: n(services.no_price),
      },
      doctors: { total: n(doctors.total), missingBio: n(doctors.no_bio) },
      branches: {
        total: n(branches.total),
        missingWorkingHours: n(branches.no_hours),
      },
      specialties: { total: n(specialties.total) },
      // Zero means "none listed", never "no insurance accepted".
      insurance: {
        total: n(insurers.total),
        configured: n(insurers.total) > 0,
      },
      closures: { days: closures.length, withinDays: CLOSURE_WINDOW_DAYS },
      policies: bookingPolicies(clinic),
    };
  }

  /**
   * F-24: every active service this tenant offers, deduped by id, at its
   * `base_price` — a clinic-wide PREVIEW, exactly as `clinicDetail()` already
   * previews services for a guest before a branch is chosen. Booking still
   * resolves the branch-scoped price via `listBranchServices()`, which is the
   * only source `book_appointment`/`book_public_appointment` ever use.
   *
   * `onlyAtBranches` is present only on a service linked to specific branches:
   * the names of the open ones, so the list is never read as "at every branch".
   */
  async listTenantServices(tenantId: string) {
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes, ${effectivePriceSql('s')} AS base_price, s.pricing_type,
              ${limitedToBranchesSql()} AS only_at_branches
         ${TENANT_SERVICES_FROM}
        ORDER BY s.name LIMIT 50`,
      [tenantId],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      durationMinutes: n(r.duration_minutes),
      price: r.base_price == null ? null : n(r.base_price),
      pricingType: r.pricing_type as string,
      ...(r.only_at_branches
        ? { onlyAtBranches: r.only_at_branches as string[] }
        : {}),
    }));
  }

  /**
   * Public free-slot lookup for a chosen clinic's branch + doctor on a day.
   *
   * The owning tenant is resolved SERVER-SIDE from the branch, never trusted
   * from the caller. Slot computation is delegated to the existing
   * AvailabilityService (no scheduling logic is duplicated here).
   */
  async publicAvailability(
    branchId: string,
    staffId: string,
    date: string,
    slotMinutes?: number,
  ) {
    const tenantId = await this.tenantOfPublicBranch(branchId);

    // N-4: `staffId` used to be forwarded completely unchecked, so the F-4
    // branch/doctor mismatch was reachable ANONYMOUSLY — a visitor could ask
    // for (branch A, doctor who only works at branch B) and get windows back.
    await this.assertDoctorAtBranch(tenantId, branchId, staffId);

    // Reuse the tenant's own availability engine with the server-resolved tenant.
    return this.availability.windows(tenantId, {
      branchId,
      staffId,
      date,
      slotMinutes,
    } as never);
  }

  /**
   * WHERE a branch is and WHEN it is open — the two questions the assistant
   * could not answer at all, because nothing in the AI surface had ever read
   * `working_hours` and only `clinicDetail` exposed an address (during the
   * discovery step, long before "where are you?" is usually asked).
   *
   * `is_closed` vs. "no row at all" is reported EXPLICITLY, never collapsed:
   * a clinic that has not configured its hours must produce "the clinic has not
   * published its hours", not an invented schedule and not a false "we are
   * closed that day". That distinction is the whole point of `configured`.
   *
   * `tenantId` scopes the lookup for an AUTHENTICATED own-clinic caller (the
   * WhatsApp bot, which already represents exactly one clinic). Omitting it
   * selects the anonymous path, where the public eligibility predicate applies
   * instead — so a guest can only ever read a clinic that opted in.
   */
  async branchInfo(
    branchId: string,
    opts: { tenantId?: string } = {},
  ): Promise<{
    branch: {
      id: string;
      name: string;
      address: string | null;
      city: string | null;
      phone: string | null;
      whatsapp: string | null;
      timezone: string;
    };
    clinic: { id: string; name: string; phone: string | null };
    policies: {
      cancellationHours: number;
      paymentRequired: boolean;
      selfCancellationEnabled: boolean;
      selfRescheduleEnabled: boolean;
      bookingConfirmation: string;
    };
    workingHours: {
      dayOfWeek: number;
      day: string;
      status: 'OPEN' | 'CLOSED' | 'NOT_PUBLISHED';
      hours: { start: string; end: string }[];
    }[];
    workingHoursConfigured: boolean;
    upcomingClosures: { date: string; name: string | null }[];
    specialties: string[];
    insuranceListConfigured: boolean;
    insuranceListPartial: boolean;
    acceptedInsurance: string[];
  }> {
    const scoped = opts.tenantId
      ? {
          clause: `AND b."tenantId" = $2::uuid`,
          params: [branchId, opts.tenantId],
        }
      : { clause: `AND ${eligibleClinic()}`, params: [branchId] };

    // F-09: `t.contact_phone`, `ts.cancellation_hours` and `ts.payment_required`
    // already existed (read by the booking/cancellation code paths) but no
    // AI-reachable tool ever selected them, so "what's your cancellation
    // policy?" or "do I need to pay online?" had no structured answer — only
    // an optional, clinic-authored KB note (F-08) could ever cover it.
    const rows = await this.dataSource.query(
      `SELECT b.id, b.name, b.address, b.phone, b.whatsapp_phone, b.timezone,
              b."tenantId" AS tenant_id, t.name AS clinic_name, t.contact_phone,
              ts.cancellation_hours, ts.payment_required,
              ts.self_cancellation_enabled, ts.self_reschedule_enabled,
              COALESCE(c.name_ar, c.name_en) AS city
         FROM branches b
         JOIN tenants t ON t.id = b."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         LEFT JOIN cities c ON c.id = b.city_id
        WHERE b.id = $1::uuid AND b.is_active = true AND b.deleted_at IS NULL
          ${scoped.clause}
        LIMIT 1`,
      scoped.params,
    );
    const row = rows[0];
    if (!row)
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });

    const timezone = (row.timezone as string) || PLATFORM_TIME_ZONE;
    const [hours, closures, specialties, insurers] = await Promise.all([
      this.dataSource.query(
        `SELECT day_of_week, start_time, end_time, is_closed
           FROM working_hours
          WHERE "branchId" = $1::uuid AND "tenantId" = $2::uuid
          ORDER BY day_of_week, start_time`,
        [branchId, row.tenant_id],
      ),
      this.upcomingClosures(row.tenant_id as string, timezone, branchId),
      this.dataSource.query(
        `SELECT s.name_en, s.name_ar
           FROM tenant_specialties ts
           JOIN specialties s ON s.id = ts."specialtyId" AND s.is_active = true
          WHERE ts."tenantId" = $1::uuid
          ORDER BY s.sort_order, s.name_en
          LIMIT ${MAX_BRANCH_SPECIALTIES}`,
        [row.tenant_id],
      ),
      this.acceptedInsurers(row.tenant_id as string, branchId),
    ]);

    const hourRows: BranchHoursRow[] = (hours as Record<string, unknown>[]).map(
      (h) => ({
        day_of_week: n(h.day_of_week),
        start_time: h.start_time as string,
        end_time: h.end_time as string,
        is_closed: h.is_closed === true,
      }),
    );

    return {
      branch: {
        id: row.id as string,
        name: row.name as string,
        address: (row.address as string) ?? null,
        city: (row.city as string) ?? null,
        phone: (row.phone as string) ?? null,
        whatsapp: (row.whatsapp_phone as string) ?? null,
        timezone,
      },
      clinic: {
        id: row.tenant_id as string,
        name: row.clinic_name as string,
        phone: (row.contact_phone as string) ?? null,
      },
      policies: bookingPolicies(row),
      // D1: the booking rule (`branchWeek`), not a re-derivation. Once a
      // branch lists any hours, an unlisted weekday is CLOSED; NOT_PUBLISHED
      // is left only for a branch with no hours at all (same contract value).
      workingHours: branchWeek(hourRows).map(
        ({ dayOfWeek, status, hours }) => ({
          dayOfWeek,
          day: WEEKDAYS[dayOfWeek],
          status:
            status === 'NOT_CONFIGURED' ? ('NOT_PUBLISHED' as const) : status,
          hours,
        }),
      ),
      workingHoursConfigured: hours.length > 0,
      // Lists come LAST: the tool result is truncated from the end.
      upcomingClosures: closures.slice(0, MAX_CLOSURES),
      specialties: (specialties as Record<string, unknown>[]).map(bilingual),
      insuranceListConfigured: insurers.length > 0,
      insuranceListPartial: insurers.length > MAX_BRANCH_INSURERS,
      acceptedInsurance: insurers.slice(0, MAX_BRANCH_INSURERS),
    };
  }

  /**
   * The days in the next {@link CLOSURE_WINDOW_DAYS} with a holiday closure —
   * company-wide, or of the given branch (of any active branch when none is
   * given), recurring ones resolved by the same rule the availability engine
   * applies.
   */
  private async upcomingClosures(
    tenantId: string,
    timezone: string,
    branchId?: string,
  ): Promise<{ date: string; name: string | null }[]> {
    const [y, m, d] = zonedYmd(new Date(), timezone).split('-').map(Number);
    const days = Array.from({ length: CLOSURE_WINDOW_DAYS }, (_, i) =>
      new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10),
    );
    const params = [tenantId, days[0], days[days.length - 1]];
    const branches = branchId ? '$4::uuid' : ACTIVE_BRANCH_IDS;
    if (branchId) params.push(branchId);
    const rows: { date: string; name: string | null; is_recurring: boolean }[] =
      await this.dataSource.query(
        `SELECT to_char(h.date, 'YYYY-MM-DD') AS date, h.name, h.is_recurring
           FROM holidays h
          WHERE h."tenantId" = $1::uuid
            AND (h."branchId" IS NULL OR h."branchId" IN (${branches}))
            AND (h.is_recurring = true OR h.date BETWEEN $2::date AND $3::date)
          ORDER BY h.date`,
        params,
      );
    return days.flatMap((day) => {
      const holiday = rows.find((h) => holidayAppliesOn(h, day));
      return holiday ? [{ date: day, name: holiday.name ?? null }] : [];
    });
  }

  /**
   * The insurers this clinic has linked for this branch: payer NAMES only, never
   * the contract reference. A link counts only while it, its registry payer and
   * its provider profile are live; the simulator's test payers never count.
   * Returns one more than the cap, so the caller can tell the list is partial.
   */
  private async acceptedInsurers(
    tenantId: string,
    branchId: string,
  ): Promise<string[]> {
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT DISTINCT py.name_en, py.name_ar
         ${LIVE_INSURER_LINKS_FROM}
          AND (pp."branchId" IS NULL OR pp."branchId" = $2::uuid)
        ORDER BY py.name_en
        LIMIT ${INSURER_FETCH_LIMIT}`,
      [tenantId, branchId],
    );
    return rows.map(bilingual);
  }

  /**
   * A doctor's RECURRING weekly working pattern at a branch — the answer to
   * "when does Dr. X work?", which is a different question from "is Dr. X free
   * at 10:00 next Tuesday?" and was previously answered by running the second
   * one and reporting its failure.
   *
   * This is the SCHEDULE (which days and hours they are rostered), never the
   * AVAILABILITY (what is actually still free once bookings, blocks, holidays
   * and time off are subtracted). Callers that need bookable times must use
   * `AvailabilityService.rangeWindows` (via the AI availability tool); the returned `note` says so, because conflating
   * the two is precisely how a fully-booked Tuesday gets offered to a patient.
   */
  async doctorSchedule(
    tenantId: string,
    branchId: string,
    staffId: string,
  ): Promise<{
    doctor: {
      id: string;
      name: string;
      title: string | null;
      bio: string | null;
      specialties: { slug: string; nameAr: string; nameEn: string }[];
    };
    weekly: {
      dayOfWeek: number;
      day: string;
      hours: { start: string; end: string }[];
    }[];
    worksAtBranch: boolean;
    note: string;
  }> {
    await this.assertDoctorAtBranch(tenantId, branchId, staffId);

    const [profile] = await this.dataSource.query(
      `SELECT sp.id, COALESCE(u.full_name, 'Doctor') AS name, ${providerIdentityColumns('sp')}, sp.bio
         FROM staff_profiles sp
         LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
        WHERE sp.id = $2::uuid AND sp."tenantId" = $1::uuid AND sp.deleted_at IS NULL
          AND ${eligibleProviderSql('sp')}
        LIMIT 1`,
      [tenantId, staffId],
    );
    if (!profile)
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Doctor not found' });

    // F-09: same fields `listBranchDoctors` now carries — a doctor's specialty
    // and bio are answerable wherever the assistant discusses that doctor, not
    // only from the branch-level list.
    const specialties =
      (await this.specialtiesForStaff([profile.id as string])).get(
        profile.id as string,
      ) ?? [];
    const classifications = (
      await this.classificationsForStaff([profile.id as string])
    ).get(profile.id as string);

    // The doctor's shifts come from the availability service, the one place
    // that reads `staff_schedules` against branch hours. This method used to
    // run its own query and intersection, and more than once told a patient
    // about a working day, or a number of shifts, that booking did not have.
    const week = await this.availability.weeklyShifts(
      tenantId,
      branchId,
      staffId,
    );

    return {
      doctor: {
        id: profile.id as string,
        name: profile.name as string,
        ...providerIdentity(profile, classifications),
        bio: (profile.bio as string) ?? null,
        specialties,
      },
      weekly: week.map(({ dayOfWeek, shifts }) => ({
        dayOfWeek,
        day: WEEKDAYS[dayOfWeek],
        hours: shifts.flatMap((s) => s.windows),
      })),
      worksAtBranch: true,
      note: 'This is the recurring roster, not free time. Existing bookings, blocked periods, holidays and leave are NOT subtracted — use the availability tool for bookable slots.',
    };
  }

  /** Bulk-loads each medical provider's selected classifications. */
  async classificationsForStaff(
    staffIds: string[],
  ): Promise<Map<string, ProviderClassification[]>> {
    const result = new Map<string, ProviderClassification[]>();
    if (staffIds.length === 0) return result;
    const rows = await this.dataSource.query(CLASSIFICATIONS_FOR_STAFF_SQL, [
      staffIds,
    ]);
    for (const r of rows as Record<string, unknown>[]) {
      const staffId = r.staff_id as string;
      const list = result.get(staffId) ?? [];
      list.push({
        id: r.id as string,
        name: r.name as string,
        parentName: (r.parent_name as string) ?? null,
      });
      result.set(staffId, list);
    }
    return result;
  }

  /** Bulk-loads `{slug, nameAr, nameEn}` specialties per staff id (P5 — bilingual, client selects). */
  async specialtiesForStaff(
    staffIds: string[],
  ): Promise<Map<string, { slug: string; nameAr: string; nameEn: string }[]>> {
    const result = new Map<
      string,
      { slug: string; nameAr: string; nameEn: string }[]
    >();
    if (staffIds.length === 0) return result;
    const rows = await this.dataSource.query(
      `SELECT ss."staffId" AS staff_id, sp.slug, sp.name_ar, sp.name_en
         FROM staff_specialties ss
         JOIN specialties sp ON sp.id = ss."specialtyId"
        WHERE ss."staffId" = ANY($1::uuid[])
        ORDER BY sp.sort_order ASC`,
      [staffIds],
    );
    for (const r of rows as Record<string, unknown>[]) {
      const staffId = r.staff_id as string;
      const list = result.get(staffId) ?? [];
      list.push({
        slug: r.slug as string,
        nameAr: r.name_ar as string,
        nameEn: r.name_en as string,
      });
      result.set(staffId, list);
    }
    return result;
  }

  /**
   * Owning tenant of a branch that is publicly bookable RIGHT NOW. Fails closed. Booking pipeline
   * (availability): a visible clinic that cannot take an online booking is refused with
   * `ONLINE_BOOKING_UNAVAILABLE`, an unknown/hidden one with 404.
   */
  private async tenantOfPublicBranch(branchId: string): Promise<string> {
    const rows = await this.dataSource.query(
      `SELECT b."tenantId" AS tenant_id, (${CLINIC_HAS_PLATFORM_ACCESS}) AS booking_open
         FROM branches b
         JOIN tenants t ON t.id = b."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE b.id = $1 AND b.is_active = true AND b.deleted_at IS NULL
          AND ${eligibleClinic()}`,
      [branchId],
    );
    const tenantId: string | undefined = rows[0]?.tenant_id;
    if (!tenantId)
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
    if (rows[0].booking_open === false) throw onlineBookingUnavailable();
    return tenantId;
  }

  /** Public-side branch/doctor pairing check. Fails closed. */
  private async assertDoctorAtBranch(
    tenantId: string,
    branchId: string,
    staffId: string,
  ): Promise<void> {
    const rows = await this.dataSource.query(
      `SELECT 1
         FROM staff_profiles sp
         JOIN staff_schedules ss
           ON ss."staffId" = sp.id AND ss."branchId" = $3 AND ss.is_active = true
        WHERE sp.id = $2
          AND sp."tenantId" = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}
        LIMIT 1`,
      [tenantId, staffId, branchId],
    );
    if (!rows[0]) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'This doctor is not available at the selected branch',
      });
    }
  }
}
