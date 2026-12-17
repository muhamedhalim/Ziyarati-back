import { categorySelectedSql } from '../services/offerable-service.filter';
import {
  branchOffersServiceSql,
  providerBranchOffersServiceSql,
  serviceCategoryJoinsSql,
} from '../services/branch-catalog';

import { DEFAULT_CHANGE_WINDOW_HOURS } from '../patient-actions/patient-change-window.service';
import {
  eligibleClinicSql,
  onlineBookingUnavailable,
} from './public-eligibility';

import { eligibleProviderSql } from '../staff/provider-eligibility.sql';

/**
 * SQL fragments, limits and small helpers shared by the public discovery
 * units (directory, clinic facts, media). Module-internal: other modules
 * import the few public names through `public-discovery.service.ts`.
 */

export const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** `day_of_week` is 0=Sun … 6=Sat throughout the scheduling domain. */
export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** Postgres `time` comes back as 'HH:MM:SS'; nobody needs the seconds. */
export const hhmm = (t: string | null | undefined): string =>
  (t ?? '').slice(0, 5);

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Contract C2a — `tenants.slug` is unique and unique-indexed, and a UUID cannot
 * collide with the slug format, so a single caller-supplied identifier
 * unambiguously resolves to one lookup strategy. Checked in application code
 * (never relying on a Postgres `::uuid` cast to reject a bad value) so a
 * malformed identifier never reaches the database as a raw type error.
 */
export const isUuid = (value: string): boolean => UUID_RE.test(value.trim());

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
export const eligibleClinic = (): string =>
  eligibleClinicSql({ lock: 'visible' });

/**
 * The branch catalogue rule lives in `services/branch-catalog.ts` (one owner
 * for the readers here, the booking write and listing readiness — audit S-04).
 * `BRANCH_OFFERS_SERVICE` requires `sp` to be the price row of THIS branch;
 * `PROVIDER_BRANCH_OFFERS_SERVICE` needs `s` (services) and `sp` (staff_profiles).
 */
export const BRANCH_OFFERS_SERVICE = branchOffersServiceSql();
export const PROVIDER_BRANCH_OFFERS_SERVICE = providerBranchOffersServiceSql(
  's',
  'sp',
);

/**
 * A service belongs to a public category when it is attached to that MAIN
 * category or to one of its active, non-deleted subcategories. Needs the
 * `s` (services) and `sc` (the main category) aliases.
 */
export const CATEGORY_OR_ACTIVE_SUBS = `(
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
export const SERVICE_CATEGORY_JOINS = serviceCategoryJoinsSql();

/** Every service the clinic `$1` offers, clinic-wide. */
export const TENANT_SERVICES_FROM = `FROM services s
         ${SERVICE_CATEGORY_JOINS}
        WHERE s."tenantId" = $1 AND s.is_active = true AND s.deleted_at IS NULL
          AND ${categorySelectedSql()}`;

/** Every doctor bookable at an active branch of the clinic `$1`. Needs DISTINCT. */
export const TENANT_DOCTORS_FROM = `FROM staff_profiles sp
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
export const CLOSURE_WINDOW_DAYS = 30;
export const MAX_CLOSURES = 10;
export const MAX_BRANCH_SPECIALTIES = 15;
/** The tool result is token-budgeted; a longer insurer list is flagged partial. */
export const MAX_BRANCH_INSURERS = 30;
/** One more than is shown, which is how a longer list is detected. */
export const INSURER_FETCH_LIMIT = MAX_BRANCH_INSURERS + 1;

/**
 * The insurer links of the clinic `$1` that count: the link, its registry payer
 * and its provider profile are live, and the simulator's test payers never do.
 * The caller narrows which branches the profile may belong to.
 */
export const LIVE_INSURER_LINKS_FROM = `FROM nphies_tenant_payers tp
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
export const CLINIC_CURRENCY_SQL = `COALESCE(NULLIF(btrim(ts.currency), ''), t.default_currency)`;

export const MARKETPLACE_PROFILE_JOIN = `LEFT JOIN clinic_marketplace_listings mpl ON mpl.tenant_id = t.id`;
/**
 * The clinic's registration numbers, read from where the clinic maintains them —
 * no copy is kept for the marketplace. The current Tax Profile is the one source
 * of legal identity (`payments/legal-identity.ts`); the Profile form's CR number
 * applies only while the Tax Profile has none, the rule invoices already use.
 */
export const CLINIC_REGISTRATION_JOIN = `LEFT JOIN tenant_tax_profiles ttp ON ttp."tenantId" = t.id
             LEFT JOIN tenant_tax_profile_versions ttv ON ttv.id = ttp.current_version_id AND ttv."tenantId" = t.id`;
export const CLINIC_REGISTRATION_COLUMNS = `COALESCE(NULLIF(btrim(ttv.cr_number), ''), NULLIF(btrim(t.commercial_registration_number), '')) AS cr_number, CASE WHEN ttv.vat_registered THEN NULLIF(btrim(ttv.vat_number), '') END AS vat_number`;
export const MARKETPLACE_PROFILE_COLUMNS = `mpl.status AS listing_status, mpl.description_ar, mpl.description_en, mpl.cover_storage_key`;

/**
 * One open window of a branch, or one closed day, as the marketplace shows it
 * (0 = Sunday … 6 = Saturday). D1: once a branch lists any hours, each weekday
 * it does not list is `closed` — booking treats it as closed, so the page must
 * not leave it looking unknown. A branch with no rows still has no entries.
 */
export interface BranchHours {
  dayOfWeek: number;
  open: string | null;
  close: string | null;
  closed: boolean;
}

/** Trimmed text, or null when there is none to show. */
export const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

/** Ids of the clinic `$1`'s active branches. */
export const ACTIVE_BRANCH_IDS = `SELECT ab.id FROM branches ab
         WHERE ab."tenantId" = $1::uuid AND ab.is_active = true AND ab.deleted_at IS NULL`;

/** SQL: the column holds no visible text. */
export const blankSql = (column: string): string =>
  `(${column} IS NULL OR ${column} !~ '\\S')`;

/** The booking rules a patient may be told, from a `tenant_settings` row. */
export const bookingPolicies = (row: Record<string, unknown>) => ({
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
export const bilingual = (r: Record<string, unknown>): string =>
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

export const MAX_PUBLIC_CATEGORIES = 60;
/** Real services shown inside a category's folder on the Marketplace. */
export const SAMPLE_SERVICES_PER_CATEGORY = 3;
/** How many of a category's per-clinic rows are sampled for those services. */
export const SAMPLE_CATEGORY_IDS_PER_GROUP = 4;
