import { effectivePriceSql } from '../services/service-pricing';
import { categorySelectedSql } from '../services/offerable-service.filter';
import { holidayAppliesOn } from '../scheduling/holiday.service';
import {
  BranchHoursRow,
  branchOpenWindowsForWeekday,
  clipShiftToBranchHours,
  hhmmToMinutes,
  minutesToHhmm,
} from '../scheduling/branch-hours';
import { Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { slugify } from '../../common/utils/slugify.util';
import { AvailabilityService } from '../scheduling/availability.service';
import { DEFAULT_CHANGE_WINDOW_HOURS } from '../patient-actions/patient-change-window.service';
import {
  CLINIC_HAS_PLATFORM_ACCESS,
  VISIBLE_WHILE_LOCKED,
  clinicIsMarketplaceApproved,
  onlineBookingUnavailable,
} from './public-eligibility';
import { PublicDiscoveryAccessService } from './public-discovery-access.service';

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** `day_of_week` is 0=Sun … 6=Sat throughout the scheduling domain. */
const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** Postgres `time` comes back as 'HH:MM:SS'; nobody needs the seconds. */
const hhmm = (t: string | null | undefined): string => (t ?? '').slice(0, 5);

import {
  isStoredLogoKey,
  publicClinicLogoUrl,
} from '../tenant/tenant-logo.util';
import {
  isStoredCoverKey,
  publicClinicCoverUrl,
} from '../marketplace-listing/listing-cover.util';
import { PLATFORM_TIME_ZONE, zonedYmd } from '../scheduling/timezone.util';
import {
  ProfessionalTitle,
  professionalTitleLabelSql,
} from '../../entities/Staff/professional-title.enum';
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Contract C2a — `tenants.slug` is unique and unique-indexed, and a UUID cannot
 * collide with the slug format, so a single caller-supplied identifier
 * unambiguously resolves to one lookup strategy. Checked in application code
 * (never relying on a Postgres `::uuid` cast to reject a bad value) so a
 * malformed identifier never reaches the database as a raw type error.
 */
const isUuid = (value: string): boolean => UUID_RE.test(value.trim());

/**
 * The VISIBILITY predicate every public page/listing query shares: an APPROVED,
 * active, non-deleted clinic that has explicitly opted in to public booking.
 *
 * Deliberately NOT gated on platform access (owner decision 2026-12-09): a locked
 * clinic - trial ended, subscription lapsed - stays visible, so its page and the
 * patient assistant on it keep working; only an online BOOKING is refused, via
 * the booking pipeline, which selects `CLINIC_HAS_PLATFORM_ACCESS AS booking_open`
 * next to this predicate (no row = unknown clinic -> 404; row but not open ->
 * {@link onlineBookingUnavailable}).
 *
 * `COALESCE(ts.public_booking_enabled, false)` makes a MISSING settings row mean
 * "not opted in" rather than "unset, therefore allowed" — the same fail-closed
 * posture the rest of this feature uses. Requires the caller to alias `tenants`
 * as `t` and LEFT JOIN `tenant_settings` as `ts`.
 *
 * Spec 022 (T031): and the platform approved its marketplace listing - `TRUE` while
 * `MARKETPLACE_LISTING_APPROVAL_ENFORCED` is off. A function, not a constant, so the flag is read
 * per query.
 */
export const eligibleClinic = (): string => `t.approval_status = 'APPROVED'
   AND t.is_active = true
   AND t.deleted_at IS NULL
   AND COALESCE(ts.public_booking_enabled, false) = true
   AND ${VISIBLE_WHILE_LOCKED}
   AND ${clinicIsMarketplaceApproved()}`;

/**
 * "Explicit configuration wins" — the branch-scoped service rule (D1).
 *
 * `service_prices (serviceId, branchId, price, is_active)` already existed with
 * `UNIQUE(serviceId, branchId)`; nothing read it. Now:
 *
 *  - a service with AT LEAST ONE active `service_prices` row is offered ONLY at
 *    the branches that have one, at that row's price; and
 *  - a service with NO rows at all is unconfigured legacy data — offered
 *    everywhere at `services.base_price`.
 *
 * So a clinic that never touches branch pricing keeps working exactly as before,
 * while a clinic that does configure it gets real per-branch restriction and
 * per-branch pricing. Requires `sp` to be the LEFT JOIN for THIS branch.
 */
const BRANCH_OFFERS_SERVICE = `(
     sp.id IS NOT NULL
     OR NOT EXISTS (
       SELECT 1 FROM service_prices sp2
        WHERE sp2."serviceId" = s.id AND sp2.is_active = true
     )
   )`;

/**
 * The service is offered where the provider works: not restricted by branch, or priced at one of
 * their scheduled branches. Shared by the doctor profile and the service page, so each lists the
 * other. Needs the `s` (services) and `sp` (staff_profiles) aliases.
 */
const PROVIDER_BRANCH_OFFERS_SERVICE = `(
  NOT EXISTS (
    SELECT 1 FROM service_prices pr
     WHERE pr."serviceId" = s.id AND pr.is_active = true)
  OR EXISTS (
    SELECT 1 FROM service_prices pr
      JOIN staff_schedules ssc ON ssc."branchId" = pr."branchId"
       AND ssc."staffId" = sp.id AND ssc.is_active = true
     WHERE pr."serviceId" = s.id AND pr.is_active = true)
)`;

/**
 * A service belongs to a public category when it is attached to that MAIN
 * category or to one of its active, non-deleted subcategories. Needs the
 * `s` (services) and `sc` (the main category) aliases.
 */
const CATEGORY_OR_ACTIVE_SUBS = `(
  s."categoryId" = sc.id
  OR s."categoryId" IN (
    SELECT sub.id FROM service_categories sub
     WHERE sub."parentId" = sc.id
       AND sub.is_active = true
       AND sub.deleted_at IS NULL
  )
)`;

/**
 * The category half of "can this service be offered?" for the raw queries the
 * assistant and public booking read: a category the clinic has not selected in
 * Services → Categories (or whose main category it has not) takes its services
 * out. Same rule as `ServiceService.available()`. Needs the `s` (services) alias.
 */
const SERVICE_CATEGORY_JOINS = `LEFT JOIN service_categories c ON c.id = s."categoryId"
         LEFT JOIN service_categories p ON p.id = c."parentId"`;

/** Every service the clinic `$1` offers, clinic-wide. */
const TENANT_SERVICES_FROM = `FROM services s
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1 AND s.is_active = true AND s.deleted_at IS NULL
          AND ${categorySelectedSql()}`;

/** Every doctor bookable at an active branch of the clinic `$1`. Needs DISTINCT. */
const TENANT_DOCTORS_FROM = `FROM staff_profiles sp
         JOIN staff_schedules ss ON ss."staffId" = sp.id AND ss.is_active = true
         JOIN branches b ON b.id = ss."branchId"
                         AND b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL
         LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
        WHERE sp."tenantId" = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}`;

export interface CatalogNames {
  services: Array<{ id: string; name: string }>;
  doctors: Array<{ id: string; name: string }>;
}

/**
 * `PublicDiscoveryService.catalogNames` for a one-off job that has only a
 * database connection.
 */
export async function queryCatalogNames(
  db: { query(sql: string, parameters?: unknown[]): Promise<unknown> },
  tenantId: string,
): Promise<CatalogNames> {
  const [services, doctors] = await Promise.all([
    db.query(`SELECT s.id, s.name ${TENANT_SERVICES_FROM} ORDER BY s.name`, [
      tenantId,
    ]),
    db.query(
      `SELECT DISTINCT sp.id, COALESCE(u.full_name, 'Doctor') AS name
         ${TENANT_DOCTORS_FROM}
        ORDER BY name`,
      [tenantId],
    ),
  ]);
  return { services, doctors } as CatalogNames;
}

/** How far ahead `branchInfo` reports closures, and how much of each list it returns. */
const CLOSURE_WINDOW_DAYS = 30;
const MAX_CLOSURES = 10;
const MAX_BRANCH_SPECIALTIES = 15;
/** The tool result is token-budgeted; a longer insurer list is flagged partial. */
const MAX_BRANCH_INSURERS = 30;
/** One more than is shown, which is how a longer list is detected. */
const INSURER_FETCH_LIMIT = MAX_BRANCH_INSURERS + 1;

/**
 * The insurer links of the clinic `$1` that count: the link, its registry payer
 * and its provider profile are live, and the simulator's test payers never do.
 * The caller narrows which branches the profile may belong to.
 */
const LIVE_INSURER_LINKS_FROM = `FROM nphies_tenant_payers tp
         JOIN nphies_provider_profiles pp
           ON pp.id = tp.provider_profile_id AND pp."tenantId" = tp."tenantId"
         JOIN nphies_payers py
           ON py.id = tp.payer_id AND py.is_active = true
          AND py.environment = pp.environment
        WHERE tp."tenantId" = $1::uuid AND tp.is_active = true
          AND pp.status <> 'SUSPENDED'
          AND pp.environment <> 'simulated'`;

/**
 * The clinic's marketplace listing (spec 022): description and cover for the public clinic page.
 * Alias `mpl` — the listing gate (`clinicIsMarketplaceApproved`) uses `cml` in its own subquery.
 */
/**
 * The currency a patient is shown — the one bookings are CHARGED in
 * (`tenant_settings.currency`, read by `readBookingSettings`), falling back to
 * the tenant default only when the setting is blank. Before (settings audit
 * 2026-12-11, T-11) the public pages showed `tenants.default_currency` while
 * the booking charged `tenant_settings.currency`. Requires `t` + `ts`.
 */
const CLINIC_CURRENCY_SQL = `COALESCE(NULLIF(btrim(ts.currency), ''), t.default_currency)`;

const MARKETPLACE_PROFILE_JOIN = `LEFT JOIN clinic_marketplace_listings mpl ON mpl.tenant_id = t.id`;
const MARKETPLACE_PROFILE_COLUMNS = `mpl.status AS listing_status, mpl.description_ar, mpl.description_en, mpl.cover_storage_key`;

/** One `working_hours` row of a branch as the marketplace shows it (0 = Sunday … 6 = Saturday). */
interface BranchHours {
  dayOfWeek: number;
  open: string | null;
  close: string | null;
  closed: boolean;
}

/** Trimmed text, or null when there is none to show. */
const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

/** Ids of the clinic `$1`'s active branches. */
const ACTIVE_BRANCH_IDS = `SELECT ab.id FROM branches ab
         WHERE ab."tenantId" = $1::uuid AND ab.is_active = true AND ab.deleted_at IS NULL`;

/** SQL: the column holds no visible text. */
const blankSql = (column: string): string =>
  `(${column} IS NULL OR ${column} !~ '\\S')`;

/** The booking rules a patient may be told, from a `tenant_settings` row. */
const bookingPolicies = (row: Record<string, unknown>) => ({
  cancellationHours:
    row.cancellation_hours == null
      ? DEFAULT_CHANGE_WINDOW_HOURS
      : n(row.cancellation_hours),
  paymentRequired: row.payment_required !== false,
  // Fail closed, like the columns: no settings row means "not enabled".
  selfCancellationEnabled: row.self_cancellation_enabled === true,
  selfRescheduleEnabled: row.self_reschedule_enabled === true,
  // What actually happens, not the stored `booking_confirmation` column: no
  // booking path reads that column — a booking is confirmed at once unless an
  // online payment is due — so a stored "MANUAL" would make the assistant
  // promise a review step that never happens (WhatsApp journey audit, gap 2).
  bookingConfirmation: 'AUTO' as const,
});

/** "Name EN / الاسم" — one compact string per lookup row. */
const bilingual = (r: Record<string, unknown>): string =>
  [r.name_en, r.name_ar]
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .join(' / ');

/** Upper bound on the public category index (busiest first). */
/**
 * RL-14 — highest page any public listing serves. 500 × 24 rows is far beyond
 * the catalogue; above it a crafted `page` only forced deep OFFSET scans (and,
 * past int range, an error path) on unauthenticated routes.
 */
export const MAX_PUBLIC_PAGE = 500;
export const clampPublicPage = (v: number | undefined): number =>
  Number.isFinite(v)
    ? Math.min(Math.max(1, Math.floor(v as number)), MAX_PUBLIC_PAGE)
    : 1;

const MAX_PUBLIC_CATEGORIES = 60;
/** Real services shown inside a category's folder on the Marketplace. */
const SAMPLE_SERVICES_PER_CATEGORY = 3;
/** How many of a category's per-clinic rows are sampled for those services. */
const SAMPLE_CATEGORY_IDS_PER_GROUP = 4;

/**
 * Public (anonymous) clinic discovery for the website chat widget.
 *
 * READ-ONLY, cross-tenant, and STRICTLY limited to public marketing fields of
 * APPROVED + active + opted-in clinics (name/slug/logo, branch name/city/address,
 * service names/prices, doctor titles). It never exposes private tenant data
 * (patients, finance, settings, contacts) and never mutates anything — so it is
 * safe to serve unauthenticated.
 *
 * SOFT DELETES: every query here is raw SQL, so TypeORM's automatic
 * `deleted_at IS NULL` filter does NOT apply. Each one therefore spells the
 * predicate out. Missing it previously published soft-deleted branches,
 * discontinued services at stale prices, and departed staff members' real names
 * to anonymous callers.
 */
@Injectable()
export class PublicDiscoveryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly availability: AvailabilityService,
    /**
     * Re-checks the REAL access decision for the one clinic a page or booking is about, so direct
     * access to a locked clinic never waits on the eligibility table. Optional so unit tests that
     * construct the service without billing keep working.
     */
    @Optional() private readonly clinicAccess?: PublicDiscoveryAccessService,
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
   *    (the branch's `working_hours` rows; a day with no row is unpublished).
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
        ? `SELECT t.id, t.name, t.slug, t.logo_url, ${CLINIC_CURRENCY_SQL} AS default_currency, t.default_timezone, ${MARKETPLACE_PROFILE_COLUMNS}
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
             ${MARKETPLACE_PROFILE_JOIN}
            WHERE t.id = $1::uuid AND ${eligibleClinic()}`
        : `SELECT t.id, t.name, t.slug, t.logo_url, ${CLINIC_CURRENCY_SQL} AS default_currency, t.default_timezone, ${MARKETPLACE_PROFILE_COLUMNS}
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
             ${MARKETPLACE_PROFILE_JOIN}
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
        `SELECT id, public_slug, name, description, duration_minutes,
                ${effectivePriceSql('services')} AS base_price FROM services
            WHERE "tenantId" = $1 AND is_active = true AND deleted_at IS NULL
            ORDER BY name LIMIT $2 OFFSET $3`,
        [clinicId, sSize, (sPage - 1) * sSize],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total FROM services
            WHERE "tenantId" = $1 AND is_active = true AND deleted_at IS NULL`,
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
                    to_char(wh.start_time, 'HH24:MI') AS open_time,
                    to_char(wh.end_time, 'HH24:MI') AS close_time,
                    wh.is_closed
               FROM working_hours wh
              WHERE wh."tenantId" = $1 AND wh."branchId" = ANY($2::uuid[])
              ORDER BY wh.day_of_week, wh.start_time`,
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
    const hoursByBranch = new Map<string, BranchHours[]>();
    for (const h of hourRows) {
      const list = hoursByBranch.get(h.branch_id as string) ?? [];
      const closed = h.is_closed === true;
      list.push({
        dayOfWeek: n(h.day_of_week),
        open: closed ? null : (h.open_time as string),
        close: closed ? null : (h.close_time as string),
        closed,
      });
      hoursByBranch.set(h.branch_id as string, list);
    }
    const profileApproved = tenant.listing_status === 'APPROVED';
    const pricesByService = new Map<
      string,
      { branchId: string; price: number }[]
    >();
    for (const row of priceRows) {
      const list = pricesByService.get(row.service_id as string) ?? [];
      list.push({ branchId: row.branch_id as string, price: n(row.price) });
      pricesByService.set(row.service_id as string, list);
    }
    const allBranchIds: string[] = allBranchRows.map((b) => b.id as string);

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
          hours: hoursByBranch.get(b.id as string) ?? [],
          timezone: (b.timezone as string) || PLATFORM_TIME_ZONE,
        })),
        total: n(branchCount[0]?.total),
        page: bPage,
        pageSize: bSize,
      },
      services: {
        items: serviceRows.map((s: Record<string, unknown>) => {
          const perBranch = pricesByService.get(s.id as string);
          const prices = perBranch?.length
            ? perBranch
            : allBranchIds.map((branchId) => ({
                branchId,
                price: n(s.base_price),
              }));
          return {
            id: s.id as string,
            slug: (s.public_slug as string | null) ?? null,
            name: s.name as string,
            description: (s.description as string) ?? null,
            durationMinutes: n(s.duration_minutes),
            prices,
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
   * Services actually offered AT a branch, at that branch's price.
   *
   * `tenantId` is the caller's already-resolved clinic (from
   * `PublicBookingContextService`), never a caller-supplied value.
   *
   * F-09: `description` is now selected and returned — previously the column
   * existed (used by the Marketplace projections) but no AI-reachable tool
   * ever read it, so the assistant could never answer "what does this service
   * involve?" beyond the bare name.
   */
  async listBranchServices(
    tenantId: string,
    branchId: string,
    opts: { staffId?: string } = {},
  ) {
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
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes,
              COALESCE(sp.price, ${effectivePriceSql('s')}) AS price,
              s.pricing_type
         FROM services s
         LEFT JOIN service_prices sp
                ON sp."serviceId" = s.id AND sp."branchId" = $2 AND sp.is_active = true
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1
          AND s.is_active = true
          AND s.deleted_at IS NULL
          AND ${categorySelectedSql()}
          AND ${BRANCH_OFFERS_SERVICE}${doctorScope}
        ORDER BY s.name LIMIT 50`,
      params,
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      durationMinutes: n(r.duration_minutes),
      price: r.price == null ? null : n(r.price),
      pricingType: r.pricing_type as string,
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
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes,
              COALESCE(sp.price, ${effectivePriceSql('s')}) AS price,
              COALESCE(p.id, c.id) AS main_category_id,
              COALESCE(p.name, c.name) AS main_category_name,
              COALESCE(p.sort_order, c.sort_order) AS main_category_sort,
              CASE WHEN p.id IS NOT NULL THEN c.name END AS subcategory_name
         FROM services s
         LEFT JOIN service_prices sp
                ON sp."serviceId" = s.id AND sp."branchId" = $2 AND sp.is_active = true
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1
          AND s.is_active = true
          AND s.deleted_at IS NULL
          AND s.pricing_type <> 'VARIABLE'
          AND s.duration_minutes > 0
          AND ${categorySelectedSql()}
          AND (c.id IS NULL OR c.deleted_at IS NULL)
          AND (p.id IS NULL OR p.deleted_at IS NULL)
          AND ${BRANCH_OFFERS_SERVICE}
          AND EXISTS (
            SELECT 1 FROM staff_profiles cat_sp
              JOIN staff_schedules cat_ss
                ON cat_ss."staffId" = cat_sp.id AND cat_ss."branchId" = $2 AND cat_ss.is_active = true
             WHERE cat_sp."tenantId" = $1
               AND cat_sp.deleted_at IS NULL
               AND cat_sp.is_available_for_booking = true
               AND ${eligibleProviderSql('cat_sp')}
               AND ${configuredServicesSql('cat_sp', 'ARRAY[s.id]')})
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
           LEFT JOIN service_prices sp
                  ON sp."serviceId" = s.id AND sp."branchId" = $2 AND sp.is_active = true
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
   */
  async listTenantServices(tenantId: string) {
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.description, s.duration_minutes, ${effectivePriceSql('s')} AS base_price, s.pricing_type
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

    const byDay = new Map<number, Record<string, unknown>[]>();
    for (const h of hours as Record<string, unknown>[]) {
      const d = n(h.day_of_week);
      byDay.set(d, [...(byDay.get(d) ?? []), h]);
    }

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
      workingHours: WEEKDAYS.map((day, dayOfWeek) => {
        const rowsForDay = byDay.get(dayOfWeek);
        if (!rowsForDay?.length) {
          return {
            dayOfWeek,
            day,
            status: 'NOT_PUBLISHED' as const,
            hours: [],
          };
        }
        const open = rowsForDay.filter((r) => r.is_closed !== true);
        return open.length
          ? {
              dayOfWeek,
              day,
              status: 'OPEN' as const,
              hours: open.map((r) => ({
                start: hhmm(r.start_time as string),
                end: hhmm(r.end_time as string),
              })),
            }
          : { dayOfWeek, day, status: 'CLOSED' as const, hours: [] };
      }),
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

    // Staff schedule ∩ branch open hours, through the SAME rule booking uses
    // (`branchOpenWindowsForWeekday` + `clipShiftToBranchHours`, which
    // `StaffScheduleService.getAvailability` also calls). This used to be a
    // separate SQL intersection that disagreed with booking in two ways: a
    // weekday with NO `working_hours` row at a branch that HAS hours was shown
    // as a working day (booking treats it as closed), and an overnight branch
    // window was ignored. The assistant then said "Dr. X works Fridays" and the
    // availability tool answered "not working that day".
    const [scheduleRows, hourRows] = await Promise.all([
      this.dataSource.query(
        `SELECT ss.day_of_week, ss.start_time, ss.end_time
           FROM staff_schedules ss
          WHERE ss."staffId" = $2::uuid
            AND ss."tenantId" = $1::uuid
            AND ss."branchId" = $3::uuid
            AND ss.is_active = true
          ORDER BY ss.day_of_week, ss.start_time`,
        [tenantId, staffId, branchId],
      ) as Promise<Record<string, unknown>[]>,
      this.dataSource.query(
        `SELECT day_of_week, start_time, end_time, is_closed
           FROM working_hours
          WHERE "branchId" = $1::uuid AND "tenantId" = $2::uuid`,
        [branchId, tenantId],
      ) as Promise<BranchHoursRow[]>,
    ]);

    const byDay = new Map<number, { start: string; end: string }[]>();
    for (const r of scheduleRows) {
      const d = n(r.day_of_week);
      const clipped = clipShiftToBranchHours(
        {
          start: hhmmToMinutes(hhmm(r.start_time as string)),
          end: hhmmToMinutes(hhmm(r.end_time as string)),
        },
        branchOpenWindowsForWeekday(
          (hourRows ?? []).map((h) => ({
            ...h,
            day_of_week: n(h.day_of_week),
          })),
          d,
        ),
      );
      for (const w of clipped) {
        byDay.set(d, [
          ...(byDay.get(d) ?? []),
          { start: minutesToHhmm(w.start), end: minutesToHhmm(w.end) },
        ]);
      }
    }

    return {
      doctor: {
        id: profile.id as string,
        name: profile.name as string,
        ...providerIdentity(profile, classifications),
        bio: (profile.bio as string) ?? null,
        specialties,
      },
      weekly: [...byDay.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([dayOfWeek, hours]) => ({
          dayOfWeek,
          day: WEEKDAYS[dayOfWeek],
          hours,
        })),
      worksAtBranch: true,
      note: 'This is the recurring roster, not free time. Existing bookings, blocked periods, holidays and leave are NOT subtracted — use the availability tool for bookable slots.',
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
                       LEFT JOIN service_prices sp ON sp."serviceId" = s.id AND sp."branchId" = b.id AND sp.is_active = true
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
                  LEFT JOIN service_prices sp ON sp."serviceId" = s.id AND sp."branchId" = b.id AND sp.is_active = true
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
      this.specialtiesForStaff(staffIds),
      this.classificationsForStaff(staffIds),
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
      await this.classificationsForStaff([doctor.id as string])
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
      this.specialtiesForStaff([doctor.id as string]).then(
        (m) => m.get(doctor.id as string) ?? [],
      ),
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
           LEFT JOIN service_prices sp ON sp."serviceId" = s.id AND sp."branchId" = b.id AND sp.is_active = true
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
           LEFT JOIN service_prices sp ON sp."serviceId" = s.id AND sp."branchId" = b.id AND sp.is_active = true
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
            price: n(p.price),
            currency: service.currency as string,
          }))
      : (branchRows as Record<string, unknown>[]).map((b) => ({
          branch: toBranchView(b),
          price: n(service.base_price),
          currency: service.currency as string,
        }));

    const doctorClassifications = await this.classificationsForStaff(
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

  /** Bulk-loads each medical provider's selected classifications. */
  private async classificationsForStaff(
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
  private async specialtiesForStaff(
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
   * Marketplace BE-3 (T099, contract C12) — resolves an eligible doctor's
   * `avatar_storage_key` for the streaming proxy. Re-checks eligibility
   * PER REQUEST (never cached): clinic APPROVED/active/undeleted/opted-in,
   * staff available-for-booking/undeleted. Returns `null` for an unknown
   * slug, an ineligible doctor, or a doctor with no stored avatar — the
   * controller maps every one of those to the SAME 404, so they are
   * indistinguishable from the outside (SC-019).
   */
  async resolveDoctorAvatarSource(
    slug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const rows = await this.dataSource.query(
      `SELECT sp."tenantId" AS tenant_id, sp.avatar_storage_key
         FROM staff_profiles sp
         JOIN tenants t ON t.id = sp."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sp.public_slug = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}
          AND ${eligibleClinic()}`,
      [slug.trim()],
    );
    const row = rows[0] as
      | { tenant_id: string; avatar_storage_key: string | null }
      | undefined;
    if (!row || !row.avatar_storage_key) return null;
    return { tenantId: row.tenant_id, storageKey: row.avatar_storage_key };
  }

  /**
   * Stored logo key of a clinic that is publicly listed RIGHT NOW, addressed by id or slug.
   * Eligibility is re-checked on every request; unknown / ineligible / no-logo / legacy
   * external-URL clinics are all the same null (-> one indistinguishable 404).
   */
  async resolveClinicLogoSource(
    idOrSlug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const trimmed = idOrSlug.trim();
    const rows = await this.dataSource.query(
      `SELECT t.id, t.logo_url
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE ${isUuid(trimmed) ? 't.id = $1::uuid' : 't.slug = $1'}
          AND ${eligibleClinic()}`,
      [trimmed],
    );
    const row = rows[0] as { id: string; logo_url: string | null } | undefined;
    if (!row || !isStoredLogoKey(row.logo_url)) return null;
    return { tenantId: row.id, storageKey: row.logo_url as string };
  }

  /**
   * Stream source of a clinic's marketplace cover (spec 022, T036): an eligible clinic whose listing is
   * APPROVED and holds a cover of its own. Anything else is null — the caller answers one uniform 404.
   */
  async resolveClinicCoverSource(
    idOrSlug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const trimmed = idOrSlug.trim();
    const rows = await this.dataSource.query(
      `SELECT t.id, mpl.cover_storage_key
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         JOIN clinic_marketplace_listings mpl ON mpl.tenant_id = t.id AND mpl.status = 'APPROVED'
        WHERE ${isUuid(trimmed) ? 't.id = $1::uuid' : 't.slug = $1'}
          AND ${eligibleClinic()}`,
      [trimmed],
    );
    const row = rows[0] as
      | { id: string; cover_storage_key: string | null }
      | undefined;
    if (!row || !isStoredCoverKey(row.cover_storage_key, row.id)) return null;
    return { tenantId: row.id, storageKey: row.cover_storage_key };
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
