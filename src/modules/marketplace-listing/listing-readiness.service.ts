import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { eligibleProviderSql } from '../staff/provider-eligibility.sql';
import { offeredAtBranchSql } from '../services/branch-catalog';

/**
 * Spec 022 (T032, FR-L002) — the requirement codes a clinic must meet before its marketplace
 * listing can be submitted or approved, in the contract's fixed order (`marketplace-listing.md`
 * §Readiness requirements). The order is part of the contract: the dashboard checklist and the
 * 422 `unmet` list both use it.
 */
export const READINESS_CODES = [
  'NAME',
  'DESCRIPTION',
  'LOGO',
  'BRANCH_ADDRESS',
  'BRANCH_LOCATION',
  'OPERATING_HOURS',
  'SPECIALTY',
  'PRICED_SERVICE',
  'BOOKABLE_DOCTOR',
  'BOOKING_ENABLED',
  'INTERNAL_CONTACT',
] as const;
export type ReadinessCode = (typeof READINESS_CODES)[number];

export interface ReadinessResult {
  items: Array<{ code: ReadinessCode; met: boolean }>;
  unmet: ReadinessCode[];
  ready: boolean;
}

/** A description counts when either locale holds 80–2000 characters of visible text. */
export const DESCRIPTION_MIN = 80;
export const DESCRIPTION_MAX = 2000;

/**
 * Computes readiness from live data in ONE statement (one scalar subquery per requirement), so the
 * cost does not grow with the clinic's size. The queries reuse the same rules the clinic is later
 * offered under: the active-branch test of public discovery, the bookable-provider rule of
 * `eligibleProviderSql` (as the support-desk diagnostics in `platform-support` do) and the
 * branch-pricing rule of `BRANCH_OFFERS_SERVICE` — a service is priced at a branch when it has an
 * active branch price there, or when it has no branch prices anywhere and a base price.
 *
 * Every branch-level requirement is judged per active branch ("at least one branch has it"), not
 * across one single branch, so the checklist can tell the clinic which item is missing.
 */
@Injectable()
export class ListingReadinessService {
  constructor(private readonly dataSource: DataSource) {}

  async evaluate(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<ReadinessResult> {
    const runner = manager ?? this.dataSource;
    const rows: Array<Record<string, unknown>> = await runner.query(
      `
      WITH ab AS (
        SELECT b.id, b.address, b.city_id, b.latitude, b.longitude
          FROM branches b
         WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL
      )
      SELECT
        (t.name ~ '\\S') AS name,
        EXISTS (
          SELECT 1 FROM clinic_marketplace_listings l
           WHERE l.tenant_id = t.id
             AND (char_length(btrim(COALESCE(l.description_ar, ''))) BETWEEN ${DESCRIPTION_MIN} AND ${DESCRIPTION_MAX}
               OR char_length(btrim(COALESCE(l.description_en, ''))) BETWEEN ${DESCRIPTION_MIN} AND ${DESCRIPTION_MAX})
        ) AS description,
        (t.logo_url IS NOT NULL AND t.logo_url ~ '\\S') AS logo,
        EXISTS (
          SELECT 1 FROM ab WHERE ab.address ~ '\\S' AND ab.city_id IS NOT NULL
        ) AS branch_address,
        EXISTS (
          SELECT 1 FROM ab WHERE ab.latitude IS NOT NULL AND ab.longitude IS NOT NULL
        ) AS branch_location,
        EXISTS (
          SELECT 1 FROM working_hours wh JOIN ab ON ab.id = wh."branchId"
           WHERE wh."tenantId" = $1 AND wh.is_closed = false
        ) AS operating_hours,
        EXISTS (
          SELECT 1 FROM tenant_specialties tsp
            JOIN specialties sx ON sx.id = tsp."specialtyId" AND sx.is_active = true
           WHERE tsp."tenantId" = $1
        ) AS specialty,
        EXISTS (
          SELECT 1 FROM services s CROSS JOIN ab
           WHERE s."tenantId" = $1 AND s.is_active = true AND s.deleted_at IS NULL
             AND ${offeredAtBranchSql('ab.id')}
             -- A branch price row is a price; otherwise the service needs its own.
             AND (s.base_price IS NOT NULL
                  OR EXISTS (SELECT 1 FROM service_prices pr
                              WHERE pr."serviceId" = s.id AND pr."branchId" = ab.id AND pr.is_active = true
                                AND pr.price IS NOT NULL))
        ) AS priced_service,
        EXISTS (
          SELECT 1 FROM staff_profiles sp
            JOIN users u ON u.id = sp.user_id AND u.is_active = true AND u.deleted_at IS NULL
            JOIN staff_schedules ss ON ss."staffId" = sp.id AND ss.is_active = true
            JOIN ab ON ab.id = ss."branchId"
           WHERE sp."tenantId" = $1 AND sp.deleted_at IS NULL
             AND sp.is_available_for_booking = true
             AND ${eligibleProviderSql('sp')}
        ) AS bookable_doctor,
        COALESCE(ts.public_booking_enabled, false) AS booking_enabled,
        (t.contact_phone ~ '\\S' AND t.contact_email ~ '\\S') AS internal_contact
      FROM tenants t
      LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
      WHERE t.id = $1
      `,
      [tenantId],
    );
    const row = rows[0] ?? {};
    const items = READINESS_CODES.map((code) => ({
      code,
      met: row[code.toLowerCase()] === true,
    }));
    const unmet = items.filter((i) => !i.met).map((i) => i.code);
    return { items, unmet, ready: unmet.length === 0 };
  }
}
