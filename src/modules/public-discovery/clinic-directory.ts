import { effectivePriceSql } from '../services/service-pricing';
import { categorySelectedSql } from '../services/offerable-service.filter';
import {
  branchPriceJoinSql,
  LIVE_CATEGORY_SQL,
  MAIN_CATEGORY_COLUMNS,
  MAIN_CATEGORY_ORDER,
  mainCategoryOf,
  offeredAtBranchSql,
} from '../services/branch-catalog';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { slugify } from '../../common/utils/slugify.util';
import { CLINIC_HAS_PLATFORM_ACCESS } from './public-eligibility';
import { PublicDiscoveryAccessService } from './public-discovery-access.service';

import { publicClinicLogoUrl } from '../tenant/tenant-logo.util';
import { publicClinicCoverUrl } from '../marketplace-listing/listing-cover.util';
import { PLATFORM_TIME_ZONE } from '../scheduling/timezone.util';
import { BranchHoursRow, branchWeek } from '../scheduling/branch-hours';
import {
  ProfessionalTitle,
  professionalTitleLabelSql,
} from '../../entities/Staff/professional-title.enum';
import {
  providerIdentity,
  providerIdentityColumns,
} from './provider-projection';
import {
  eligibleProviderSql,
  configuredServicesSql,
} from '../staff/provider-eligibility.sql';
import {
  n,
  isUuid,
  eligibleClinic,
  BRANCH_OFFERS_SERVICE,
  PROVIDER_BRANCH_OFFERS_SERVICE,
  CATEGORY_OR_ACTIVE_SUBS,
  SERVICE_CATEGORY_JOINS,
  TENANT_SERVICES_FROM,
  CLINIC_CURRENCY_SQL,
  MARKETPLACE_PROFILE_JOIN,
  MARKETPLACE_PROFILE_COLUMNS,
  CLINIC_REGISTRATION_JOIN,
  CLINIC_REGISTRATION_COLUMNS,
  BranchHours,
  textOrNull,
  clampPublicPage,
  MAX_PUBLIC_CATEGORIES,
  SAMPLE_SERVICES_PER_CATEGORY,
  SAMPLE_CATEGORY_IDS_PER_GROUP,
} from './public-discovery.shared';
import { ClinicFactsService } from './clinic-facts';

/**
 * The services the clinic page of `$1` lists: the clinic's offered services
 * (selected, live categories) that at least one open branch offers.
 */
const CLINIC_PAGE_SERVICES_FROM = `${TENANT_SERVICES_FROM}
          AND ${LIVE_CATEGORY_SQL}
          AND EXISTS (
            SELECT 1 FROM branches ob
             WHERE ob."tenantId" = s."tenantId" AND ob.is_active = true AND ob.deleted_at IS NULL
               AND ${offeredAtBranchSql('ob.id')})`;

/** A branch's week for the clinic page, by the rule booking applies (`branchWeek`). */
const publishedHours = (rows: BranchHoursRow[]): BranchHours[] =>
  branchWeek(rows).flatMap(({ dayOfWeek, status, hours }): BranchHours[] => {
    if (status === 'NOT_CONFIGURED') return [];
    if (status === 'CLOSED')
      return [{ dayOfWeek, open: null, close: null, closed: true }];
    return hours.map((w) => ({
      dayOfWeek,
      open: w.start,
      close: w.end,
      closed: false,
    }));
  });

/**
 * The cross-clinic directory: cities, clinic search and detail pages,
 * specialties, categories, doctor and service search and detail (audit P-02).
 *
 * Part of `PublicDiscoveryService`, moved out verbatim: the service builds one
 * instance and delegates, so its constructor and public API are unchanged.
 */
export class ClinicDirectoryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly facts: ClinicFactsService,
    private readonly clinicAccess?: PublicDiscoveryAccessService,
  ) {}

  /**
   * Can this (visible) clinic take an online booking RIGHT NOW? The real access decision, never the
   * 30 s eligibility table, so a page reports a clinic that just locked at once. A locked clinic is
   * still shown (owner decision 2026-12-09) - this only drives the page's booking affordance and the
   * assistant's guidance; the booking pipeline enforces the lock itself. Fails closed (false) when
   * the decision cannot be read; `true` when no access service is wired (unit tests).
   */
  async isClinicBookingOpen(tenantId: string): Promise<boolean> {
    return this.clinicAccess ? this.clinicAccess.hasAccess(tenantId) : true;
  }

  /**
   * Cities that actually have something bookable in them — the first step of
   * the booking flow. Derived from live branches rather than the full `cities`
   * lookup, so the visitor is never offered a city with no clinics.
   */
  async listCities(): Promise<
    { id: string; nameAr: string | null; nameEn: string | null }[]
  > {
    const rows = await this.dataSource.query(
      `SELECT DISTINCT c.id, c.name_ar, c.name_en
         FROM cities c
         JOIN branches b ON b.city_id = c.id AND b.is_active = true AND b.deleted_at IS NULL
         JOIN tenants t ON t.id = b."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE ${eligibleClinic()}
        ORDER BY c.name_en NULLS LAST
        LIMIT 200`,
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      nameAr: (r.name_ar as string) ?? null,
      nameEn: (r.name_en as string) ?? null,
    }));
  }

  /**
   * `listCities()` plus the two counts that stop an empty city list from being
   * mistaken for an empty PLATFORM.
   *
   * The city taxonomy is optional data: `branches.city_id` is nullable, and a
   * clinic that never picked a city is still perfectly bookable. `listCities()`
   * INNER JOINs `cities`, so those clinics contribute no city — and a caller
   * that saw `[]` had no way to tell "nobody has opted in" from "opted-in
   * clinics exist, none of them recorded a city". The public assistant reported
   * both as "no clinics are available", which is only true of the first.
   *
   * Returning the counts alongside makes the difference explicit and lets the
   * booking flow fall back to a city-less clinic search instead of dead-ending.
   */
  async cityCoverage(): Promise<{
    cities: { id: string; nameAr: string | null; nameEn: string | null }[];
    bookableClinics: number;
    clinicsWithoutCity: number;
  }> {
    const [cities, counts] = await Promise.all([
      this.listCities(),
      this.dataSource.query(
        `SELECT
            COUNT(DISTINCT t.id)::int AS bookable,
            COUNT(DISTINCT t.id) FILTER (WHERE b.city_id IS NULL)::int AS without_city
           FROM tenants t
           LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
           JOIN branches b
             ON b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
          WHERE ${eligibleClinic()}`,
      ),
    ]);
    return {
      cities,
      bookableClinics: n(counts[0]?.bookable),
      clinicsWithoutCity: n(counts[0]?.without_city),
    };
  }

  /**
   * Resolves a city id to its names, or `null` when it does not exist.
   *
   * Used to VALIDATE a model-proposed `cityId` before it is recorded on the
   * session: the booking context only ever holds ids the database confirmed.
   */
  async findCity(cityId: string): Promise<{
    id: string;
    nameAr: string | null;
    nameEn: string | null;
  } | null> {
    // Fails closed on a malformed id rather than letting the `::uuid` cast
    // raise: callers treat `null` as "no such city", and a driver-level error
    // would instead surface as a tool failure.
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        cityId?.trim() ?? '',
      )
    ) {
      return null;
    }
    const rows = await this.dataSource.query(
      `SELECT id, name_ar, name_en FROM cities WHERE id = $1::uuid LIMIT 1`,
      [cityId.trim()],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id as string,
          nameAr: (row.name_ar as string) ?? null,
          nameEn: (row.name_en as string) ?? null,
        }
      : null;
  }

  /**
   * Search public clinics by name/slug or an offered service (e.g. "dentist"),
   * optionally narrowed to a city.
   *
   * **AI-facing (+ legacy widget) — FROZEN signature, defaults and shape**
   * (contracts/backend-public-api.md C2 method-ownership table). The AI calls this
   * IN-PROCESS (`ai-tool-dispatch.service.ts:445`) and the shipped chat widget's
   * `useClinicSearch` depends on the bare-array, cap-24 shape. `page`/`pageSize`
   * (contract C1, BE-6) are ADDITIVE ONLY: when both are absent this returns
   * EXACTLY what it always has — a bare array, capped at 24, nothing else changed.
   * The envelope (`{items,total,page,pageSize}`) is returned ONLY when a caller
   * opts in by passing pagination params. Never change this method to satisfy a
   * Marketplace-only requirement — extend `marketplaceClinicSearch()` instead.
   */
  async searchClinics(
    query: string | undefined,
    limit = 12,
    cityId?: string,
    pagination?: { page: number; pageSize: number },
  ) {
    const like = query?.trim() ? `%${query.trim()}%` : null;
    const city = cityId?.trim() || null;
    const paginated = Boolean(pagination);
    const page = paginated ? clampPublicPage(pagination!.page) : 1;
    const pageSize = paginated
      ? Math.min(Math.max(1, pagination!.pageSize), 24)
      : Math.min(limit, 24);
    const offset = (page - 1) * pageSize;

    const rows = await this.dataSource.query(
      `SELECT t.id, t.name, t.slug, t.logo_url,
              (${CLINIC_HAS_PLATFORM_ACCESS}) AS booking_open,
              (SELECT COUNT(*)::int FROM branches b
                WHERE b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL) AS branches,
              (SELECT string_agg(x.name, ', ') FROM (
                 SELECT name FROM services
                  WHERE "tenantId" = t.id AND is_active = true AND deleted_at IS NULL
                  ORDER BY name LIMIT 4
               ) x) AS services
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE ${eligibleClinic()}
          AND ($1::text IS NULL
               OR t.name ILIKE $1 OR t.slug ILIKE $1
               OR EXISTS (SELECT 1 FROM services sv
                           WHERE sv."tenantId" = t.id AND sv.is_active = true
                             AND sv.deleted_at IS NULL AND sv.name ILIKE $1))
          AND ($3::uuid IS NULL
               OR EXISTS (SELECT 1 FROM branches cb
                           WHERE cb."tenantId" = t.id AND cb.is_active = true
                             AND cb.deleted_at IS NULL AND cb.city_id = $3::uuid))
        ORDER BY t.name ASC
        LIMIT $2 OFFSET $4`,
      [like, pageSize, city, offset],
    );
    const items = rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      name: r.name as string,
      slug: r.slug as string,
      logoUrl: publicClinicLogoUrl(r.id as string, r.logo_url as string),
      branchCount: n(r.branches),
      services: (r.services as string) ?? null,
      /** False: listed, but not taking online bookings right now (SUB-18 lock applies to booking only). */
      bookingAvailable: r.booking_open !== false,
    }));

    if (!paginated) {
      return items;
    }

    const [{ total }] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE ${eligibleClinic()}
          AND ($1::text IS NULL
               OR t.name ILIKE $1 OR t.slug ILIKE $1
               OR EXISTS (SELECT 1 FROM services sv
                           WHERE sv."tenantId" = t.id AND sv.is_active = true
                             AND sv.deleted_at IS NULL AND sv.name ILIKE $1))
          AND ($2::uuid IS NULL
               OR EXISTS (SELECT 1 FROM branches cb
                           WHERE cb."tenantId" = t.id AND cb.is_active = true
                             AND cb.deleted_at IS NULL AND cb.city_id = $2::uuid))`,
      [like, city],
    );

    return { items, total: n(total), page, pageSize };
  }

  /**
   * Public detail for a chosen clinic: branches (WITH their location), plus the
   * clinic-level service and doctor lists used to preview what it offers.
   *
   * The clinic-level lists are a PREVIEW only — booking must use
   * `listBranchServices` / `listBranchDoctors`, which apply the branch rules.
   *
   * **AI-facing (+ legacy widget) — FROZEN, including `LIMIT 50` and `base_price`**
   * (contract C2 method-ownership table). A Marketplace requirement must be
   * satisfied by `marketplaceClinicDetail()` instead of editing this method.
   *
   * Contract C2a (lookup only, no response-shape change): `clinicId` may be a
   * UUID or a `tenants.slug` value — resolution is unambiguous, since a UUID
   * cannot collide with the slug format. The UUID path's query and behaviour
   * are byte-identical to before this change. An identifier that is neither a
   * valid UUID nor a matching slug 404s — never a 400 that would reveal which
   * format was expected.
   */
  async clinicDetail(clinicId: string) {
    const trimmed = clinicId.trim();
    const tenant = await this.dataSource.query(
      isUuid(trimmed)
        ? `SELECT t.id, t.name, t.slug, t.logo_url
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.id = $1::uuid AND ${eligibleClinic()}`
        : `SELECT t.id, t.name, t.slug, t.logo_url
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.slug = $1 AND ${eligibleClinic()}`,
      [trimmed],
    );
    if (!tenant[0])
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Clinic not found' });

    // Every downstream query in this method is keyed on the RESOLVED uuid, not
    // the caller-supplied identifier — a slug lookup must not leak into the
    // branch/service/doctor queries below, which are typed as ::uuid-shaped ids.
    clinicId = tenant[0].id as string;

    const [branches, services, doctors] = await Promise.all([
      // M-3: `address` and the resolved city name are now RETURNED. `city_id`
      // used to be selected and then silently dropped by the mapper, so a
      // visitor could never tell two branches apart by where they are.
      this.dataSource.query(
        `SELECT b.id, b.name, b.address, b.city_id, c.name_ar AS city_ar, c.name_en AS city_en
           FROM branches b
           LEFT JOIN cities c ON c.id = b.city_id
          WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL
          ORDER BY b.name LIMIT 50`,
        [clinicId],
      ),
      this.dataSource.query(
        `SELECT s.id, s.name, ${effectivePriceSql('s')} AS base_price
           FROM services s
         ${SERVICE_CATEGORY_JOINS}
          WHERE s."tenantId" = $1 AND s.is_active = true AND s.deleted_at IS NULL
            AND ${categorySelectedSql()}
          ORDER BY s.name LIMIT 50`,
        [clinicId],
      ),
      // F-6: previously an unfiltered `staff_profiles` scan — it published
      // soft-deleted and non-bookable staff, and any non-clinical user with a
      // profile was rendered to the public as "Doctor" by the COALESCE.
      this.dataSource.query(
        `SELECT sp.id, COALESCE(u.full_name, 'Doctor') AS name, ${professionalTitleLabelSql('sp')} AS title
           FROM staff_profiles sp
           LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
          WHERE sp."tenantId" = $1
            AND sp.deleted_at IS NULL
            AND sp.is_available_for_booking = true
            AND ${eligibleProviderSql('sp')}
          ORDER BY name LIMIT 50`,
        [clinicId],
      ),
    ]);

    return {
      clinic: {
        id: tenant[0].id,
        name: tenant[0].name,
        slug: tenant[0].slug,
        logoUrl: publicClinicLogoUrl(
          tenant[0].id as string,
          tenant[0].logo_url,
        ),
      },
      branches: branches.map((b: Record<string, unknown>) => ({
        id: b.id as string,
        name: b.name as string,
        address: (b.address as string) ?? null,
        city: b.city_id
          ? {
              id: b.city_id as string,
              nameAr: (b.city_ar as string) ?? null,
              nameEn: (b.city_en as string) ?? null,
            }
          : null,
      })),
      services: services.map((s: Record<string, unknown>) => ({
        id: s.id as string,
        name: s.name as string,
        price: s.base_price == null ? null : n(s.base_price),
      })),
      doctors: doctors.map((d: Record<string, unknown>) => ({
        id: d.id as string,
        name: d.name as string,
        title: (d.title as string) ?? null,
      })),
    };
  }

  /**
   * Contract C2b — the Marketplace-facing clinic projection. A SEPARATE route
   * backed by a SEPARATE method (P3 remediation): `clinicDetail()` above is
   * frozen and AI-facing; nothing here changes what the assistant sees or
   * quotes. **Marketplace-facing — free to evolve.**
   *
   * P7 — every collection returns an explicit `total` and supports paging, so
   * a clinic with more than one page of branches/services/doctors never loses
   * entries silently the way the frozen method's `LIMIT 50` (no total) does.
   *
   * P3 — pricing is branch-scoped (`prices[]`), never the frozen method's
   * single clinic-wide `base_price`.
   *
   * Withheld per decision A1: `tenants.contact_email`.
   *
   * `services[]` are ordered by main category, then subcategory, then name, and
   * carry `mainCategory` / `subcategory` (null when the clinic never categorised
   * the service), so the clinic page can list its categories first. Only services
   * offered at an open branch, in a category the clinic has selected, are listed
   * ({@link CLINIC_PAGE_SERVICES_FROM}) - the rule booking and search apply.
   *
   * `services[].slug` and `doctors[].slug` are the persisted `public_slug`
   * columns (unique per clinic), so the marketplace can link each row to its
   * detail route. A row that predates the slug backfill has none and returns
   * `null` — never a derived, unpersisted slug, which would collide across
   * renames and duplicate names.
   *
   * Spec 022 v2 (T036, contract `marketplace-listing.md` §Public clinic detail v2):
   *  - removed `clinic.phone` and `branches[].phone` — ZiyaraBooking never shows a
   *    clinic phone (FR-P001); the numbers stay in the dashboard and the frozen
   *    AI projection;
   *  - added `clinic.description` and `clinic.coverUrl` from the marketplace
   *    listing, returned only while the listing is APPROVED (with the gate flag
   *    off a clinic with an unreviewed DRAFT listing is still public, and its
   *    unreviewed text must not be);
   *  - `specialties` from `tenant_specialties` (active specialties only);
   *  - `branches[].location` (both coordinates or null) and `branches[].hours`
   *    (the branch's `working_hours` rows; once a branch has any, a weekday with
   *    no row is returned as closed, and a branch with none has no entries).
   * `ratingSummary` joins with verified reviews (T062). Extend, never replace.
   * Still open: `doctors[].avatarUrl` is absent.
   */
  async marketplaceClinicDetail(
    idOrSlug: string,
    pagination: {
      branchesPage?: number;
      branchesPageSize?: number;
      servicesPage?: number;
      servicesPageSize?: number;
      doctorsPage?: number;
      doctorsPageSize?: number;
    } = {},
  ) {
    const trimmed = idOrSlug.trim();
    const page = clampPublicPage;
    const size = (v: number | undefined) => Math.min(Math.max(1, v ?? 20), 50);

    const bPage = page(pagination.branchesPage);
    const bSize = size(pagination.branchesPageSize);
    const sPage = page(pagination.servicesPage);
    const sSize = size(pagination.servicesPageSize);
    const dPage = page(pagination.doctorsPage);
    const dSize = size(pagination.doctorsPageSize);

    const tenantRows = await this.dataSource.query(
      isUuid(trimmed)
        ? `SELECT t.id, t.name, t.slug, t.logo_url, ${CLINIC_CURRENCY_SQL} AS default_currency, t.default_timezone, ${MARKETPLACE_PROFILE_COLUMNS}, ${CLINIC_REGISTRATION_COLUMNS}
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
             ${MARKETPLACE_PROFILE_JOIN}
             ${CLINIC_REGISTRATION_JOIN}
            WHERE t.id = $1::uuid AND ${eligibleClinic()}`
        : `SELECT t.id, t.name, t.slug, t.logo_url, ${CLINIC_CURRENCY_SQL} AS default_currency, t.default_timezone, ${MARKETPLACE_PROFILE_COLUMNS}, ${CLINIC_REGISTRATION_COLUMNS}
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
             ${MARKETPLACE_PROFILE_JOIN}
             ${CLINIC_REGISTRATION_JOIN}
            WHERE t.slug = $1 AND ${eligibleClinic()}`,
      [trimmed],
    );
    const tenant = tenantRows[0];
    if (!tenant)
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Clinic not found' });

    const clinicId = tenant.id as string;
    const bookingAvailable = await this.isClinicBookingOpen(clinicId);

    const [
      branchRows,
      branchCount,
      serviceRows,
      serviceCount,
      doctorRows,
      doctorCount,
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT b.id, b.name, b.address, b.latitude, b.longitude, b.timezone, b.city_id, c.name_ar AS city_ar, c.name_en AS city_en
             FROM branches b
             LEFT JOIN cities c ON c.id = b.city_id
            WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL
            ORDER BY b.name LIMIT $2 OFFSET $3`,
        [clinicId, bSize, (bPage - 1) * bSize],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total FROM branches
            WHERE "tenantId" = $1 AND is_active = true AND deleted_at IS NULL`,
        [clinicId],
      ),
      this.dataSource.query(
        `SELECT s.id, s.public_slug, s.name, s.description, s.duration_minutes,
                ${effectivePriceSql('s')} AS base_price,
                ${MAIN_CATEGORY_COLUMNS}
             ${CLINIC_PAGE_SERVICES_FROM}
            ORDER BY ${MAIN_CATEGORY_ORDER}, s.name, s.id LIMIT $2 OFFSET $3`,
        [clinicId, sSize, (sPage - 1) * sSize],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total ${CLINIC_PAGE_SERVICES_FROM}`,
        [clinicId],
      ),
      this.dataSource.query(
        `SELECT sp.id, sp.public_slug, COALESCE(u.full_name, 'Doctor') AS name, ${providerIdentityColumns('sp')}
             FROM staff_profiles sp
             LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
            WHERE sp."tenantId" = $1
              AND sp.deleted_at IS NULL
              AND sp.is_available_for_booking = true
              AND ${eligibleProviderSql('sp')}
            ORDER BY name LIMIT $2 OFFSET $3`,
        [clinicId, dSize, (dPage - 1) * dSize],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total FROM staff_profiles sp
            WHERE sp."tenantId" = $1 AND sp.deleted_at IS NULL AND sp.is_available_for_booking = true
              AND ${eligibleProviderSql('sp')}`,
        [clinicId],
      ),
    ]);

    // Per-branch prices for exactly the services on this page — mirrors
    // BRANCH_OFFERS_SERVICE's "explicit configuration wins" rule: a service
    // with at least one active service_prices row is priced per-branch; a
    // service with none is priced everywhere at base_price. "Everywhere" means
    // every ACTIVE branch of the clinic, not just the current page of
    // branches (P7 — paginating branches must never silently truncate a
    // service's price list to whichever branches happen to be on this page).
    const serviceIds = serviceRows.map(
      (s: Record<string, unknown>) => s.id as string,
    );
    const pageBranchIds = branchRows.map(
      (b: Record<string, unknown>) => b.id as string,
    );
    const [priceRows, allBranchRows, hourRows, specialtyRows]: [
      Record<string, unknown>[],
      Record<string, unknown>[],
      Record<string, unknown>[],
      Record<string, unknown>[],
    ] = await Promise.all([
      serviceIds.length
        ? this.dataSource.query(
            `SELECT sp."serviceId" AS service_id, sp."branchId" AS branch_id, sp.price
                 FROM service_prices sp
                WHERE sp."serviceId" = ANY($1::uuid[]) AND sp.is_active = true`,
            [serviceIds],
          )
        : Promise.resolve([]),
      this.dataSource.query(
        `SELECT id FROM branches WHERE "tenantId" = $1 AND is_active = true AND deleted_at IS NULL`,
        [clinicId],
      ),
      pageBranchIds.length
        ? this.dataSource.query(
            `SELECT wh."branchId" AS branch_id, wh.day_of_week,
                    wh.start_time, wh.end_time, wh.is_closed
               FROM working_hours wh
              WHERE wh."tenantId" = $1 AND wh."branchId" = ANY($2::uuid[])`,
            [clinicId, pageBranchIds],
          )
        : Promise.resolve([]),
      this.dataSource.query(
        `SELECT s.slug, s.name_ar, s.name_en
           FROM tenant_specialties tsp
           JOIN specialties s ON s.id = tsp."specialtyId" AND s.is_active = true
          WHERE tsp."tenantId" = $1
          ORDER BY s.sort_order, s.name_en`,
        [clinicId],
      ),
    ]);
    const rowsByBranch = new Map<string, BranchHoursRow[]>();
    for (const h of hourRows) {
      const list = rowsByBranch.get(h.branch_id as string) ?? [];
      list.push({
        day_of_week: n(h.day_of_week),
        start_time: h.start_time as string,
        end_time: h.end_time as string,
        is_closed: h.is_closed === true,
      });
      rowsByBranch.set(h.branch_id as string, list);
    }
    const profileApproved = tenant.listing_status === 'APPROVED';
    const pricesByService = new Map<
      string,
      { branchId: string; price: number | null }[]
    >();
    const allBranchIds: string[] = allBranchRows.map((b) => b.id as string);
    for (const row of priceRows) {
      const list = pricesByService.get(row.service_id as string) ?? [];
      // A link to a closed branch still restricts the service, but is not shown.
      if (allBranchIds.includes(row.branch_id as string))
        list.push({
          branchId: row.branch_id as string,
          price: row.price == null ? null : n(row.price),
        });
      pricesByService.set(row.service_id as string, list);
    }

    return {
      /** False: shown, but online booking is refused right now - the page offers the assistant instead. */
      bookingAvailable,
      clinic: {
        id: tenant.id as string,
        name: tenant.name as string,
        slug: tenant.slug as string,
        logoUrl: publicClinicLogoUrl(
          tenant.id as string,
          tenant.logo_url as string,
        ),
        currency: tenant.default_currency as string,
        timezone: tenant.default_timezone as string,
        description: profileApproved
          ? {
              ar: textOrNull(tenant.description_ar),
              en: textOrNull(tenant.description_en),
            }
          : { ar: null, en: null },
        coverUrl: profileApproved
          ? publicClinicCoverUrl(
              tenant.id as string,
              tenant.cover_storage_key as string | null,
            )
          : null,
        /** Null when the clinic has not entered it (or is not VAT-registered). */
        commercialRegistrationNumber: textOrNull(tenant.cr_number),
        taxNumber: textOrNull(tenant.vat_number),
      },
      branches: {
        items: branchRows.map((b: Record<string, unknown>) => ({
          id: b.id as string,
          name: b.name as string,
          address: (b.address as string) ?? null,
          city: b.city_id
            ? {
                nameAr: (b.city_ar as string) ?? null,
                nameEn: (b.city_en as string) ?? null,
              }
            : null,
          location:
            b.latitude != null && b.longitude != null
              ? { lat: n(b.latitude), lng: n(b.longitude) }
              : null,
          hours: publishedHours(rowsByBranch.get(b.id as string) ?? []),
          timezone: (b.timezone as string) || PLATFORM_TIME_ZONE,
        })),
        total: n(branchCount[0]?.total),
        page: bPage,
        pageSize: bSize,
      },
      services: {
        items: serviceRows.map((s: Record<string, unknown>) => {
          const perBranch = pricesByService.get(s.id as string);
          const prices = (
            perBranch ??
            allBranchIds.map((branchId) => ({ branchId, price: null }))
          ).map((p) => ({
            branchId: p.branchId,
            price: p.price ?? n(s.base_price),
          }));
          return {
            id: s.id as string,
            slug: (s.public_slug as string | null) ?? null,
            name: s.name as string,
            description: (s.description as string) ?? null,
            durationMinutes: n(s.duration_minutes),
            prices,
            ...mainCategoryOf(s),
          };
        }),
        total: n(serviceCount[0]?.total),
        page: sPage,
        pageSize: sSize,
      },
      doctors: {
        items: doctorRows.map((d: Record<string, unknown>) => ({
          id: d.id as string,
          slug: (d.public_slug as string | null) ?? null,
          name: d.name as string,
          title: (d.title as string) ?? null,
        })),
        total: n(doctorCount[0]?.total),
        page: dPage,
        pageSize: dSize,
      },
      specialties: specialtyRows.map((r) => ({
        slug: r.slug as string,
        nameAr: (r.name_ar as string) ?? null,
        nameEn: (r.name_en as string) ?? null,
      })),
    };
  }

  /**
   * Marketplace contract C3 — the specialty index. Only specialties with at
   * least one eligible clinic (via `tenant_specialties`) are returned, so the
   * index never advertises a dead end (US5 scenario 1). Names are returned as
   * both `nameAr`/`nameEn` — the client selects, matching `listCities()`'s
   * precedent; no `Accept-Language` negotiation (C11's single-key caching
   * depends on a locale-neutral response).
   */
  async listSpecialties(): Promise<
    { slug: string; nameAr: string; nameEn: string; clinicCount: number }[]
  > {
    const rows = await this.dataSource.query(
      `SELECT sp.slug, sp.name_ar, sp.name_en,
              COUNT(DISTINCT t.id)::int AS clinic_count
         FROM specialties sp
         JOIN tenant_specialties ts2 ON ts2."specialtyId" = sp.id
         JOIN tenants t ON t.id = ts2."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sp.is_active = true
          AND ${eligibleClinic()}
        GROUP BY sp.id, sp.slug, sp.name_ar, sp.name_en, sp.sort_order
       HAVING COUNT(DISTINCT t.id) > 0
        ORDER BY sp.sort_order ASC, sp.name_en ASC NULLS LAST`,
    );
    return rows.map((r: Record<string, unknown>) => ({
      slug: r.slug as string,
      nameAr: r.name_ar as string,
      nameEn: r.name_en as string,
      clinicCount: n(r.clinic_count),
    }));
  }

  /**
   * Marketplace contract C13 — the public category index. These are the
   * clinic-managed `service_categories` (the dashboard's /app/services
   * Categories tab), NOT the platform `specialties` taxonomy — a category the
   * clinic creates, renames, disables or deletes there is what this returns.
   *
   * Categories are tenant-owned free text (one `name`, no slug, no Arabic/English
   * pair), so the public identity is DERIVED: the same `slugify()` the service
   * slugs use, applied to the name. "Dental" at one clinic and "dental " at
   * another therefore fold into one public category. A rename changes the slug —
   * deliberately: the clinic's own wording is the source of truth and there is no
   * second place to pin an old one.
   *
   * VISIBILITY (fail-closed): the clinic is eligible and the category is active
   * and not soft-deleted. It does NOT require a service yet — a category the
   * clinic has just added must appear straight away, which is the whole point
   * of syncing it from the dashboard. `serviceCount`/`services` count only
   * active, not-deleted services actually offered at an active branch (the
   * `searchServices` rule), so a still-empty category reads "0 services" and
   * its results page shows the normal empty state.
   *
   * Capped at `MAX_PUBLIC_CATEGORIES`, busiest first, so a platform with a long
   * tail of one-off names cannot make this an unbounded payload.
   */
  async listCategories(): Promise<
    {
      slug: string;
      name: string;
      clinicCount: number;
      serviceCount: number;
      services: {
        slug: string;
        name: string;
        clinic: { name: string; slug: string };
      }[];
    }[]
  > {
    // `service_count` is a correlated count, not a JOIN: a category the clinic
    // has just created (or emptied) has no bookable service yet and must still
    // be listed, which an inner join to `services` silently dropped.
    const rows = (await this.dataSource.query(
      `SELECT sc.id, sc.name, t.id AS tenant_id,
              (
                SELECT COUNT(DISTINCT s.id)::int
                  FROM services s
                 WHERE ${CATEGORY_OR_ACTIVE_SUBS}
                   AND s."tenantId" = t.id
                   AND s.is_active = true
                   AND s.deleted_at IS NULL
                   AND EXISTS (
                     SELECT 1
                       FROM branches b
                       ${branchPriceJoinSql('b.id')}
                      WHERE b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
                        AND ${BRANCH_OFFERS_SERVICE}
                   )
              ) AS service_count
         FROM service_categories sc
         JOIN tenants t ON t.id = sc."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sc.is_active = true
          AND sc.deleted_at IS NULL
          AND sc."parentId" IS NULL
          AND ${eligibleClinic()}`,
    )) as Record<string, unknown>[];

    interface Group {
      slug: string;
      names: Map<string, number>;
      categoryIds: { id: string; serviceCount: number }[];
      tenants: Set<string>;
      serviceCount: number;
    }
    const groups = new Map<string, Group>();
    for (const r of rows) {
      const display = this.cleanCategoryName(r.name as string);
      const slug = slugify(display, '');
      if (!slug) continue; // a name with no letters/digits has no public identity
      let g = groups.get(slug);
      if (!g) {
        g = {
          slug,
          names: new Map(),
          categoryIds: [],
          tenants: new Set(),
          serviceCount: 0,
        };
        groups.set(slug, g);
      }
      g.names.set(display, (g.names.get(display) ?? 0) + 1);
      g.categoryIds.push({
        id: r.id as string,
        serviceCount: n(r.service_count),
      });
      g.tenants.add(r.tenant_id as string);
      g.serviceCount += n(r.service_count);
    }

    const top = [...groups.values()]
      .sort(
        (a, b) =>
          b.tenants.size - a.tenants.size ||
          b.serviceCount - a.serviceCount ||
          a.slug.localeCompare(b.slug),
      )
      .slice(0, MAX_PUBLIC_CATEGORIES);
    if (top.length === 0) return [];

    // A few real services per category — the folder's contents on the
    // Marketplace. Bounded: at most `SAMPLE_CATEGORY_IDS_PER_GROUP` category rows
    // per group, `SAMPLE_SERVICES_PER_CATEGORY` services each.
    const sampleIds = top.flatMap((g) =>
      [...g.categoryIds]
        .sort((a, b) => b.serviceCount - a.serviceCount)
        .slice(0, SAMPLE_CATEGORY_IDS_PER_GROUP)
        .map((c) => c.id),
    );
    const sampleRows = (await this.dataSource.query(
      `SELECT x.category_id, x.public_slug, x.name, x.clinic_name, x.clinic_slug
         FROM service_categories sc
         JOIN tenants t ON t.id = sc."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         CROSS JOIN LATERAL (
           SELECT sc.id AS category_id, s.public_slug, s.name,
                  t.name AS clinic_name, t.slug AS clinic_slug
             FROM services s
            WHERE ${CATEGORY_OR_ACTIVE_SUBS}
              AND s."tenantId" = t.id
              AND s.is_active = true
              AND s.deleted_at IS NULL
              AND EXISTS (
                SELECT 1
                  FROM branches b
                  ${branchPriceJoinSql('b.id')}
                 WHERE b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
                   AND ${BRANCH_OFFERS_SERVICE}
              )
            ORDER BY s.name ASC, s.id ASC
            LIMIT ${SAMPLE_SERVICES_PER_CATEGORY}
         ) x
        WHERE sc.id = ANY($1::uuid[])
          AND sc.is_active = true
          AND sc.deleted_at IS NULL
          AND ${eligibleClinic()}`,
      [sampleIds],
    )) as Record<string, unknown>[];

    const samplesByCategory = new Map<string, Record<string, unknown>[]>();
    for (const r of sampleRows) {
      const id = r.category_id as string;
      const list = samplesByCategory.get(id) ?? [];
      list.push(r);
      samplesByCategory.set(id, list);
    }

    return top.map((g) => {
      // The wording most clinics use wins; a tie falls to the alphabetically
      // first so the choice is stable between requests.
      const name = [...g.names.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      )[0][0];

      const candidates = g.categoryIds
        .flatMap((c) => samplesByCategory.get(c.id) ?? [])
        .sort(
          (a, b) =>
            String(a.name).localeCompare(String(b.name)) ||
            String(a.clinic_slug).localeCompare(String(b.clinic_slug)),
        );
      // One service per clinic first (variety), then fill from what is left.
      const seenClinics = new Set<string>();
      const picked: Record<string, unknown>[] = [];
      for (const c of candidates) {
        if (picked.length >= SAMPLE_SERVICES_PER_CATEGORY) break;
        if (seenClinics.has(c.clinic_slug as string)) continue;
        seenClinics.add(c.clinic_slug as string);
        picked.push(c);
      }
      for (const c of candidates) {
        if (picked.length >= SAMPLE_SERVICES_PER_CATEGORY) break;
        if (!picked.includes(c)) picked.push(c);
      }

      return {
        slug: g.slug,
        name,
        clinicCount: g.tenants.size,
        serviceCount: g.serviceCount,
        services: picked.map((p) => ({
          slug: p.public_slug as string,
          name: p.name as string,
          clinic: {
            name: p.clinic_name as string,
            slug: p.clinic_slug as string,
          },
        })),
      };
    });
  }

  /** Collapses runs of whitespace and trims — the category name as displayed. */
  private cleanCategoryName(name: string): string {
    return String(name ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Resolves a public category slug to every matching category id across
   * eligible clinics, using the same derivation as `listCategories()`. Empty
   * when nothing matches — the caller answers with an empty page, never a 404
   * (an unknown category is indistinguishable from one with no results).
   */
  private async categoryIdsForSlug(slug: string): Promise<string[]> {
    const key = slugify(slug, '');
    if (!key) return [];
    const rows = (await this.dataSource.query(
      `SELECT sc.id, sc.name, sc."parentId" AS parent_id
         FROM service_categories sc
         JOIN tenants t ON t.id = sc."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sc.is_active = true
          AND sc.deleted_at IS NULL
          AND ${eligibleClinic()}`,
    )) as Record<string, unknown>[];
    // The public identity belongs to MAIN categories only (subcategories are a
    // clinic-side refinement); a main's results include its subcategories'.
    const mainIds = rows
      .filter(
        (r) =>
          !r.parent_id &&
          slugify(this.cleanCategoryName(r.name as string), '') === key,
      )
      .map((r) => r.id as string);
    const matched = new Set(mainIds);
    const subIds = rows
      .filter((r) => r.parent_id && matched.has(r.parent_id as string))
      .map((r) => r.id as string);
    return [...mainIds, ...subIds];
  }

  /**
   * Marketplace contract C4 — specialty detail: clinics and doctors
   * associated with it, city-filterable, paginated. A specialty whose `slug`
   * does not exist at all 404s (a genuinely bad slug); a specialty that
   * exists but currently has zero eligible clinics returns 200 with empty
   * collections instead — a 404 there would be indistinguishable from a bad
   * slug (US5 scenario 3).
   */
  async specialtyDetail(
    slug: string,
    opts: {
      cityId?: string;
      clinicsPage?: number;
      clinicsPageSize?: number;
      doctorsPage?: number;
      doctorsPageSize?: number;
    } = {},
  ) {
    const [specialty] = await this.dataSource.query(
      `SELECT id, slug, name_ar, name_en FROM specialties WHERE slug = $1 AND is_active = true`,
      [slug.trim()],
    );
    if (!specialty) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Specialty not found',
      });
    }

    const city = opts.cityId?.trim() || null;
    const clinicsPage = clampPublicPage(opts.clinicsPage);
    const clinicsPageSize = Math.min(
      Math.max(1, opts.clinicsPageSize ?? 24),
      24,
    );
    const doctorsPage = clampPublicPage(opts.doctorsPage);
    const doctorsPageSize = Math.min(
      Math.max(1, opts.doctorsPageSize ?? 24),
      24,
    );

    const [clinicRows, [{ clinicTotal }], doctorRows, [{ doctorTotal }]] =
      await Promise.all([
        this.dataSource.query(
          `SELECT DISTINCT t.id, t.name, t.slug, t.logo_url,
                  (SELECT COUNT(*)::int FROM branches b
                    WHERE b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL) AS branches
             FROM tenants t
             JOIN tenant_specialties ts2 ON ts2."tenantId" = t.id AND ts2."specialtyId" = $1
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE ${eligibleClinic()}
              AND ($3::uuid IS NULL
                   OR EXISTS (SELECT 1 FROM branches cb
                               WHERE cb."tenantId" = t.id AND cb.is_active = true
                                 AND cb.deleted_at IS NULL AND cb.city_id = $3::uuid))
            ORDER BY t.name ASC
            LIMIT $2::int OFFSET (($4::int - 1) * $2::int)`,
          [specialty.id, clinicsPageSize, city, clinicsPage],
        ),
        this.dataSource.query(
          `SELECT COUNT(DISTINCT t.id)::int AS "clinicTotal"
             FROM tenants t
             JOIN tenant_specialties ts2 ON ts2."tenantId" = t.id AND ts2."specialtyId" = $1
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE ${eligibleClinic()}
              AND ($2::uuid IS NULL
                   OR EXISTS (SELECT 1 FROM branches cb
                               WHERE cb."tenantId" = t.id AND cb.is_active = true
                                 AND cb.deleted_at IS NULL AND cb.city_id = $2::uuid))`,
          [specialty.id, city],
        ),
        this.dataSource.query(
          `SELECT DISTINCT sf.id, sf.public_slug, ${providerIdentityColumns('sf')}, u.full_name,
                  t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug
             FROM staff_profiles sf
             JOIN users u ON u.id = sf.user_id
             JOIN staff_specialties ss2 ON ss2."staffId" = sf.id AND ss2."specialtyId" = $1
             JOIN tenants t ON t.id = sf."tenantId"
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE sf.deleted_at IS NULL
              AND sf.is_available_for_booking = true
              AND ${eligibleProviderSql('sf')}
              AND ${eligibleClinic()}
              AND ($3::uuid IS NULL
                   OR EXISTS (SELECT 1 FROM branches cb
                               WHERE cb."tenantId" = t.id AND cb.is_active = true
                                 AND cb.deleted_at IS NULL AND cb.city_id = $3::uuid))
            ORDER BY title ASC NULLS LAST, u.full_name ASC NULLS LAST, sf.id ASC
            LIMIT $2::int OFFSET (($4::int - 1) * $2::int)`,
          [specialty.id, doctorsPageSize, city, doctorsPage],
        ),
        this.dataSource.query(
          `SELECT COUNT(DISTINCT sf.id)::int AS "doctorTotal"
             FROM staff_profiles sf
             JOIN users u ON u.id = sf.user_id
             JOIN staff_specialties ss2 ON ss2."staffId" = sf.id AND ss2."specialtyId" = $1
             JOIN tenants t ON t.id = sf."tenantId"
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE sf.deleted_at IS NULL
              AND sf.is_available_for_booking = true
              AND ${eligibleProviderSql('sf')}
              AND ${eligibleClinic()}
              AND ($2::uuid IS NULL
                   OR EXISTS (SELECT 1 FROM branches cb
                               WHERE cb."tenantId" = t.id AND cb.is_active = true
                                 AND cb.deleted_at IS NULL AND cb.city_id = $2::uuid))`,
          [specialty.id, city],
        ),
      ]);

    return {
      specialty: {
        slug: specialty.slug as string,
        nameAr: specialty.name_ar as string,
        nameEn: specialty.name_en as string,
      },
      clinics: {
        items: clinicRows.map((r: Record<string, unknown>) => ({
          id: r.id as string,
          name: r.name as string,
          slug: r.slug as string,
          logoUrl: publicClinicLogoUrl(r.id as string, r.logo_url as string),
          branchCount: n(r.branches),
        })),
        total: n(clinicTotal),
        page: clinicsPage,
        pageSize: clinicsPageSize,
      },
      doctors: {
        items: doctorRows.map((r: Record<string, unknown>) => ({
          id: r.id as string,
          slug: (r.public_slug as string | null) ?? null,
          name: (r.full_name as string | null) ?? null,
          title: (r.title as string) ?? null,
          clinic: {
            id: r.tenant_id as string,
            name: r.tenant_name as string,
            slug: r.tenant_slug as string,
          },
        })),
        total: n(doctorTotal),
        page: doctorsPage,
        pageSize: doctorsPageSize,
      },
    };
  }

  /**
   * Marketplace BE-2 (T061, contract C5) — cross-clinic doctor search.
   * Only staff of eligible clinics, available-for-booking, not soft-deleted.
   * `avatarUrl` is ALWAYS the C12 proxy URL, INCLUDING the `api/v1` global
   * prefix (`app.setGlobalPrefix('api/v1')` in main.ts) — the Marketplace's
   * `next.config.ts` rewrite only proxies `/api/:path*`, so a path missing
   * that prefix would 404 on the frontend, not reach this backend at all
   * (found and fixed live during T063) — never `staff.service.ts`'s
   * presigned URL (P2/FR-086) — and is present
   * only when the doctor actually has a stored avatar, so the frontend can
   * render initials without ever probing the proxy speculatively.
   */
  async searchDoctors(filters: {
    q?: string;
    cityId?: string;
    specialtySlug?: string;
    clinicSlug?: string;
    professionalTitle?: ProfessionalTitle;
    page?: number;
    pageSize?: number;
  }) {
    const grade = filters.professionalTitle ?? null;
    const like = filters.q?.trim() ? `%${filters.q.trim()}%` : null;
    const city = filters.cityId?.trim() || null;
    const specialtySlug = filters.specialtySlug?.trim() || null;
    const clinicSlug = filters.clinicSlug?.trim() || null;
    const page = clampPublicPage(filters.page);
    const pageSize = Math.min(Math.max(1, filters.pageSize ?? 24), 24);

    // Independently-numbered WHERE fragments per query — a shared fragment
    // string reused across two queries with different param orders is a
    // real, easy-to-get-wrong trap (parameter numbers must match THAT
    // query's own array), so each is spelled out rather than shared.
    const [rows, [{ total }]] = await Promise.all([
      this.dataSource.query(
        `SELECT sp.id, sp.public_slug, ${providerIdentityColumns('sp')}, sp.avatar_storage_key,
                u.full_name, t.name AS tenant_name, t.slug AS tenant_slug
           FROM staff_profiles sp
           JOIN users u ON u.id = sp.user_id
           JOIN tenants t ON t.id = sp."tenantId"
           LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
          WHERE sp.deleted_at IS NULL
            AND sp.is_available_for_booking = true
            AND ${eligibleProviderSql('sp')}
            AND ($7::text IS NULL
                 OR (sp.is_medical_provider = true AND sp.professional_title::text = $7))
            AND ${eligibleClinic()}
            AND ($2::text IS NULL OR u.full_name ILIKE $2)
            AND ($3::uuid IS NULL
                 OR EXISTS (SELECT 1 FROM branches cb
                             WHERE cb."tenantId" = t.id AND cb.is_active = true
                               AND cb.deleted_at IS NULL AND cb.city_id = $3::uuid))
            AND ($4::text IS NULL
                 OR EXISTS (SELECT 1 FROM staff_specialties ss3
                             JOIN specialties sp3 ON sp3.id = ss3."specialtyId"
                             WHERE ss3."staffId" = sp.id AND sp3.slug = $4))
            AND ($5::text IS NULL OR t.slug = $5)
          ORDER BY u.full_name ASC NULLS LAST
          LIMIT $1::int OFFSET (($6::int - 1) * $1::int)`,
        [pageSize, like, city, specialtySlug, clinicSlug, page, grade],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total
           FROM staff_profiles sp
           JOIN users u ON u.id = sp.user_id
           JOIN tenants t ON t.id = sp."tenantId"
           LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
          WHERE sp.deleted_at IS NULL
            AND sp.is_available_for_booking = true
            AND ${eligibleProviderSql('sp')}
            AND ($5::text IS NULL
                 OR (sp.is_medical_provider = true AND sp.professional_title::text = $5))
            AND ${eligibleClinic()}
            AND ($1::text IS NULL OR u.full_name ILIKE $1)
            AND ($2::uuid IS NULL
                 OR EXISTS (SELECT 1 FROM branches cb
                             WHERE cb."tenantId" = t.id AND cb.is_active = true
                               AND cb.deleted_at IS NULL AND cb.city_id = $2::uuid))
            AND ($3::text IS NULL
                 OR EXISTS (SELECT 1 FROM staff_specialties ss3
                             JOIN specialties sp3 ON sp3.id = ss3."specialtyId"
                             WHERE ss3."staffId" = sp.id AND sp3.slug = $3))
            AND ($4::text IS NULL OR t.slug = $4)`,
        [like, city, specialtySlug, clinicSlug, grade],
      ),
    ]);

    const staffIds = rows.map((r: Record<string, unknown>) => r.id as string);
    const [specialtiesByStaff, classificationsByStaff] = await Promise.all([
      this.facts.specialtiesForStaff(staffIds),
      this.facts.classificationsForStaff(staffIds),
    ]);

    const items = rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      slug: r.public_slug as string,
      name: (r.full_name as string) ?? null,
      ...providerIdentity(r, classificationsByStaff.get(r.id as string)),
      avatarUrl: r.avatar_storage_key
        ? `/api/v1/public/discovery/doctors/${r.public_slug}/avatar`
        : null,
      clinic: { name: r.tenant_name as string, slug: r.tenant_slug as string },
      specialties: specialtiesByStaff.get(r.id as string) ?? [],
    }));

    return { items, total: n(total), page, pageSize };
  }

  /**
   * Marketplace BE-2 (T061, contract C6) — doctor detail by public slug.
   * `branches` feeds FR-083's context-depth decision (exactly one branch ⇒
   * the Marketplace can pre-set it unambiguously). DTO is an ALLOW-LIST —
   * user email/phone, schedules, `booking_buffer_minutes`, commissions and
   * internal ratings are never selected in the first place, not merely
   * omitted from the mapping.
   */
  async doctorDetail(slug: string) {
    const rows = await this.dataSource.query(
      `SELECT sp.id, sp.public_slug, ${providerIdentityColumns('sp')}, sp.bio, sp.avatar_storage_key,
              u.full_name, t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug,
              ${CLINIC_CURRENCY_SQL} AS currency
         FROM staff_profiles sp
         JOIN users u ON u.id = sp.user_id
         JOIN tenants t ON t.id = sp."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sp.public_slug = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}
          AND ${eligibleClinic()}`,
      [slug.trim()],
    );
    const doctor = rows[0] as Record<string, unknown> | undefined;
    if (!doctor) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Doctor not found' });
    }
    const bookingAvailable = await this.isClinicBookingOpen(
      doctor.tenant_id as string,
    );

    const classifications = (
      await this.facts.classificationsForStaff([doctor.id as string])
    ).get(doctor.id as string);
    const [branches, specialties, services] = await Promise.all([
      this.dataSource.query(
        `SELECT DISTINCT b.id, b.name, b.address, c.name_ar AS city_ar, c.name_en AS city_en
           FROM staff_schedules ssc
           JOIN branches b ON b.id = ssc."branchId" AND b.is_active = true AND b.deleted_at IS NULL
           LEFT JOIN cities c ON c.id = b.city_id
          WHERE ssc."staffId" = $1 AND ssc.is_active = true
          ORDER BY b.name ASC`,
        [doctor.id],
      ),
      this.facts
        .specialtiesForStaff([doctor.id as string])
        .then((m) => m.get(doctor.id as string) ?? []),
      // `slug` is the service's `public_slug` (unique per clinic, so the pair
      // clinic.slug + slug addresses the service detail route). A service that
      // predates the slug backfill has none; that stays an honest `null`.
      this.dataSource.query(
        `SELECT s.id, s.public_slug, s.name, s.duration_minutes, ${effectivePriceSql('s')} AS base_price
           FROM staff_profiles sp
           JOIN services s ON s."tenantId" = sp."tenantId" AND s.is_active = true AND s.deleted_at IS NULL
           ${SERVICE_CATEGORY_JOINS}
          WHERE sp.id = $1
            AND ${categorySelectedSql()}
            AND ${configuredServicesSql('sp', 'ARRAY[s.id]')}
            AND ${PROVIDER_BRANCH_OFFERS_SERVICE}
          ORDER BY s.name ASC`,
        [doctor.id],
      ),
    ]);

    return {
      bookingAvailable,
      id: doctor.id as string,
      slug: doctor.public_slug as string,
      name: (doctor.full_name as string) ?? null,
      ...providerIdentity(doctor, classifications),
      bio: (doctor.bio as string) ?? null,
      avatarUrl: doctor.avatar_storage_key
        ? `/api/v1/public/discovery/doctors/${doctor.public_slug}/avatar`
        : null,
      clinic: {
        id: doctor.tenant_id as string,
        name: doctor.tenant_name as string,
        slug: doctor.tenant_slug as string,
        currency: doctor.currency as string,
      },
      branches: branches.map((b: Record<string, unknown>) => ({
        id: b.id as string,
        name: b.name as string,
        address: (b.address as string) ?? null,
        city:
          b.city_en || b.city_ar
            ? {
                nameAr: (b.city_ar as string) ?? null,
                nameEn: (b.city_en as string) ?? null,
              }
            : null,
      })),
      specialties,
      services: services.map((s: Record<string, unknown>) => ({
        id: s.id as string,
        slug: (s.public_slug as string | null) ?? null,
        name: s.name as string,
        durationMinutes: n(s.duration_minutes),
        price: s.base_price !== null ? Number(s.base_price) : null,
      })),
    };
  }

  /**
   * Marketplace BE-4 (T066, contract C7) — cross-clinic service search.
   * Honours `BRANCH_OFFERS_SERVICE` (D1): one row per **offering**
   * (service × branch), so a price is never shown detached from the branch
   * it belongs to. A branch-scoped service appears only at its configured
   * branches, at their prices; an unconfigured service appears at every
   * active branch of its clinic, at `base_price` — the exact same rule
   * `marketplaceClinicDetail()` already applies to a single clinic, here
   * expressed as a JOIN instead of a post-query merge because the result
   * spans many clinics' branch sets at once.
   */
  async searchServices(filters: {
    q?: string;
    cityId?: string;
    specialtySlug?: string;
    /** Clinic-managed service category (contract C13) — derived slug, see `listCategories()`. */
    categorySlug?: string;
    page?: number;
    pageSize?: number;
  }) {
    const like = filters.q?.trim() ? `%${filters.q.trim()}%` : null;
    const city = filters.cityId?.trim() || null;
    const specialtySlug = filters.specialtySlug?.trim() || null;
    const page = clampPublicPage(filters.page);
    const pageSize = Math.min(Math.max(1, filters.pageSize ?? 24), 24);

    // A category slug that resolves to nothing is an empty page, not a 404 and
    // not "unfiltered" — falling through would publish every service under a
    // category name that matched none.
    let categoryIds: string[] | null = null;
    const categorySlug = filters.categorySlug?.trim();
    if (categorySlug) {
      categoryIds = await this.categoryIdsForSlug(categorySlug);
      if (categoryIds.length === 0) {
        return { items: [], total: 0, page, pageSize };
      }
    }

    // Independently-numbered WHERE fragments per query — see searchDoctors().
    const [rows, [{ total }]] = await Promise.all([
      this.dataSource.query(
        `SELECT s.id, s.public_slug, s.name, s.description, s.duration_minutes,
                COALESCE(sp.price, ${effectivePriceSql('s')}) AS price, ${CLINIC_CURRENCY_SQL} AS currency,
                t.name AS clinic_name, t.slug AS clinic_slug,
                b.id AS branch_id, b.name AS branch_name
           FROM services s
           JOIN tenants t ON t.id = s."tenantId"
           LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
           JOIN branches b ON b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
           ${branchPriceJoinSql('b.id')}
          WHERE s.is_active = true
            AND s.deleted_at IS NULL
            AND ${eligibleClinic()}
            AND ${BRANCH_OFFERS_SERVICE}
            AND ($2::text IS NULL OR s.name ILIKE $2)
            AND ($3::uuid IS NULL OR b.city_id = $3::uuid)
            AND ($4::text IS NULL
                 OR EXISTS (SELECT 1 FROM specialties sp4
                             WHERE sp4.id = s."specialtyId" AND sp4.slug = $4))
            AND ($6::uuid[] IS NULL OR s."categoryId" = ANY($6::uuid[]))
          ORDER BY s.name ASC, b.name ASC
          LIMIT $1::int OFFSET (($5::int - 1) * $1::int)`,
        [pageSize, like, city, specialtySlug, page, categoryIds],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total
           FROM services s
           JOIN tenants t ON t.id = s."tenantId"
           LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
           JOIN branches b ON b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
           ${branchPriceJoinSql('b.id')}
          WHERE s.is_active = true
            AND s.deleted_at IS NULL
            AND ${eligibleClinic()}
            AND ${BRANCH_OFFERS_SERVICE}
            AND ($1::text IS NULL OR s.name ILIKE $1)
            AND ($2::uuid IS NULL OR b.city_id = $2::uuid)
            AND ($3::text IS NULL
                 OR EXISTS (SELECT 1 FROM specialties sp4
                             WHERE sp4.id = s."specialtyId" AND sp4.slug = $3))
            AND ($4::uuid[] IS NULL OR s."categoryId" = ANY($4::uuid[]))`,
        [like, city, specialtySlug, categoryIds],
      ),
    ]);

    const items = rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      slug: r.public_slug as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      durationMinutes: n(r.duration_minutes),
      price: r.price == null ? null : n(r.price),
      currency: r.currency as string,
      clinic: { name: r.clinic_name as string, slug: r.clinic_slug as string },
      branch: { id: r.branch_id as string, name: r.branch_name as string },
    }));

    return { items, total: n(total), page, pageSize };
  }

  /**
   * Marketplace BE-4 (T066, contract C8) — service detail, clinic-scoped
   * (a service belongs to exactly one clinic). `offerings` applies the same
   * branch-scoped-pricing rule as `searchServices()`, computed the same way
   * `marketplaceClinicDetail()` does for a single clinic's branch set.
   * `doctors` are the bookable providers the clinic configured for the service
   * (`configuredServicesSql`) — the inverse of the doctor profile's `services`.
   */
  async serviceDetail(clinicSlug: string, serviceSlug: string) {
    const rows = await this.dataSource.query(
      `SELECT s.id, s.public_slug, s.name, s.description, s.duration_minutes, ${effectivePriceSql('s')} AS base_price,
              spec.slug AS specialty_slug, spec.name_ar AS specialty_name_ar,
              spec.name_en AS specialty_name_en,
              t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug,
              ${CLINIC_CURRENCY_SQL} AS currency
         FROM services s
         JOIN tenants t ON t.id = s."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         LEFT JOIN specialties spec ON spec.id = s."specialtyId"
        WHERE s.public_slug = $1
          AND t.slug = $2
          AND s.is_active = true
          AND s.deleted_at IS NULL
          AND ${eligibleClinic()}`,
      [serviceSlug.trim(), clinicSlug.trim()],
    );
    const service = rows[0] as Record<string, unknown> | undefined;
    if (!service) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Service not found' });
    }
    const bookingAvailable = await this.isClinicBookingOpen(
      service.tenant_id as string,
    );

    const [priceRows, branchRows, doctorRows] = await Promise.all([
      this.dataSource.query(
        `SELECT sp."branchId" AS branch_id, sp.price
           FROM service_prices sp
          WHERE sp."serviceId" = $1 AND sp.is_active = true`,
        [service.id],
      ),
      this.dataSource.query(
        `SELECT b.id, b.name, c.name_ar AS city_ar, c.name_en AS city_en
           FROM branches b
           LEFT JOIN cities c ON c.id = b.city_id
          WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL`,
        [service.tenant_id],
      ),
      this.dataSource.query(
        `SELECT sp.id, sp.public_slug, ${providerIdentityColumns('sp')}, u.full_name
           FROM staff_profiles sp
           JOIN users u ON u.id = sp.user_id
           JOIN services s ON s.id = $1 AND s."tenantId" = sp."tenantId"
           ${SERVICE_CATEGORY_JOINS}
          WHERE sp.deleted_at IS NULL
            AND sp.is_available_for_booking = true
            AND ${eligibleProviderSql('sp')}
            AND ${categorySelectedSql()}
            AND ${configuredServicesSql('sp', 'ARRAY[s.id]')}
            AND ${PROVIDER_BRANCH_OFFERS_SERVICE}
          ORDER BY u.full_name`,
        [service.id],
      ),
    ]);

    const branchById = new Map(
      (branchRows as Record<string, unknown>[]).map((b) => [b.id as string, b]),
    );
    const toBranchView = (b: Record<string, unknown>) => ({
      id: b.id as string,
      name: b.name as string,
      city:
        b.city_en || b.city_ar
          ? {
              nameAr: (b.city_ar as string) ?? null,
              nameEn: (b.city_en as string) ?? null,
            }
          : null,
    });
    const offerings = priceRows.length
      ? (priceRows as Record<string, unknown>[])
          .filter((p) => branchById.has(p.branch_id as string))
          .map((p) => ({
            branch: toBranchView(branchById.get(p.branch_id as string)!),
            price: n(p.price ?? service.base_price),
            currency: service.currency as string,
          }))
      : (branchRows as Record<string, unknown>[]).map((b) => ({
          branch: toBranchView(b),
          price: n(service.base_price),
          currency: service.currency as string,
        }));

    const doctorClassifications = await this.facts.classificationsForStaff(
      doctorRows.map((d: Record<string, unknown>) => d.id as string),
    );

    return {
      bookingAvailable,
      service: {
        id: service.id as string,
        slug: service.public_slug as string,
        name: service.name as string,
        description: (service.description as string) ?? null,
        durationMinutes: n(service.duration_minutes),
        specialty: service.specialty_slug
          ? {
              slug: service.specialty_slug as string,
              nameAr: service.specialty_name_ar as string,
              nameEn: service.specialty_name_en as string,
            }
          : null,
      },
      clinic: {
        id: service.tenant_id as string,
        name: service.tenant_name as string,
        slug: service.tenant_slug as string,
      },
      offerings,
      doctors: doctorRows.map((d: Record<string, unknown>) => ({
        id: d.id as string,
        slug: d.public_slug as string,
        name: (d.full_name as string) ?? null,
        ...providerIdentity(d, doctorClassifications.get(d.id as string)),
      })),
    };
  }
}
