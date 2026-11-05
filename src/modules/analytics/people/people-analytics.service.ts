import { Injectable } from '@nestjs/common';

import { PERMISSION } from '../../../rbac/rbac.constants';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTIVITY_VISIBLE_AUDIT_ACTIONS } from '../../activity-log/activity-allowlist';
import { AdvancedAnalyticsService } from '../advanced-analytics.service';
import { AnalyticsAggregationService } from '../analytics-aggregation.service';
import { AnalyticsCacheService, CACHE_NS } from '../analytics-cache.service';
import {
  dayRangeInZone,
  priorPeriod,
  roundRatio,
  type ReportDate,
} from '../analytics.constants';
import { QueryAdvancedAnalyticsDto } from '../dto/query-advanced-analytics.dto';
import {
  CustomerPeriodRaw,
  PeopleAggregationService,
} from './people-aggregation.service';

export interface StaffOverviewRow {
  userId: string;
  name: string | null;
  appointments: number;
  completedAppointments: number;
  cancelledAppointments: number;
  noShowAppointments: number;
  /** `null` when the staff member had no appointments (never a false 0%). */
  noShowRate: number | null;
  revenue: number;
  avgRating: number | null;
  /** Distinct clients across the appointments counted above. */
  clients: number;
  /** Allow-listed audit actions performed; `null` when the caller lacks `audit.read`. */
  activities: number | null;
}

export interface CustomerPeriodView {
  /** `null` for a branch-pinned view: customers have no branch, so it would be a clinic-wide figure. */
  newCustomers: number | null;
  activeCustomers: number;
  engagedCustomers: number;
  /** Of `newCustomers`, how many booked (non-cancelled) in the same period. `null` with `newCustomers`. */
  newCustomersBooked: number | null;
}

/**
 * Staff and customer analytics for the Advanced tab
 * (`GET /analytics/staff/overview`, `GET /analytics/customers/overview`).
 *
 * Reuses, never re-derives: the per-staff appointment/revenue/rating figures
 * come from `AnalyticsAggregationService.computeStaffPerformance` (the exact
 * function behind the existing Staff Performance report), and the
 * range/branch/currency/timezone/envelope plumbing from
 * `AdvancedAnalyticsService`. What is new is only what no existing query
 * answered: role distribution, distinct clients, audit-log activity, and the
 * customer figures.
 *
 * Scope (FR-A016): `resolveScope` runs BEFORE the cache is consulted, and the
 * cache key carries the RESOLVED branch, so a branch-restricted caller can
 * never be served a clinic-wide payload.
 */
@Injectable()
export class PeopleAnalyticsService {
  constructor(
    private readonly advanced: AdvancedAnalyticsService,
    private readonly aggregation: AnalyticsAggregationService,
    private readonly people: PeopleAggregationService,
    private readonly cache: AnalyticsCacheService,
  ) {}

  private async instants(tenantId: string, from: ReportDate, to: ReportDate) {
    const tz = await this.advanced.reportingTimezone(tenantId);
    return {
      start: dayRangeInZone(from, tz).start,
      end: dayRangeInZone(to, tz).end,
      tz,
    };
  }

  // ─────────────────────────────── Staff ─────────────────────────────────── //

  async staffOverview(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryAdvancedAnalyticsDto,
  ) {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.advanced.resolveScope(
      tenantId,
      user,
      dto.branchId,
    );
    // Part of the payload shape AND of the cache key: a caller without
    // `audit.read` must never be served a payload that carries activity counts.
    const includeActivity = user.permissions.includes(PERMISSION.AUDIT_READ);

    return this.cache.wrap(
      tenantId,
      CACHE_NS.DASHBOARD,
      `people-staff:${from}:${to}:${scope.branchId ?? 'ALL'}:${includeActivity ? 'act' : 'noact'}`,
      async () => {
        const [{ currency }, { start, end, tz }] = await Promise.all([
          this.aggregation.resolveReportingCurrency(tenantId),
          this.instants(tenantId, from, to),
        ]);

        const [roles, performance, clients, activity] = await Promise.all([
          this.people.staffByRole(tenantId, scope.branchId),
          this.aggregation.computeStaffPerformance(tenantId, {
            branchId: scope.branchId,
            from,
            to,
          }),
          this.people.staffClients(tenantId, scope.branchId, start, end),
          includeActivity
            ? this.people.staffActivity(
                tenantId,
                scope.branchId,
                start,
                end,
                ACTIVITY_VISIBLE_AUDIT_ACTIONS,
              )
            : Promise.resolve(null),
        ]);

        const clientsByStaff = new Map(clients.map((c) => [c.staffId, c]));
        const activityByUser = new Map(
          (activity ?? []).map((a) => [a.userId, a]),
        );

        const rows = new Map<string, StaffOverviewRow>();
        for (const p of performance) {
          const link = clientsByStaff.get(p.staffId);
          // Without the staff->user link the activity figure cannot be joined;
          // `staffClients` covers the same appointments, so this only guards
          // against the two reads straddling a concurrent write.
          const userId = link?.userId ?? p.staffId;
          rows.set(userId, {
            userId,
            name: p.name,
            appointments: p.total_appointments,
            completedAppointments: p.completed_appointments,
            cancelledAppointments: p.cancelled_appointments,
            noShowAppointments: p.no_show_appointments,
            noShowRate:
              p.total_appointments > 0
                ? roundRatio(p.no_show_appointments / p.total_appointments)
                : null,
            revenue: p.revenue,
            avgRating: p.avg_rating,
            clients: link?.clients ?? 0,
            activities: activity
              ? (activityByUser.get(userId)?.activities ?? 0)
              : null,
          });
        }
        // Staff who acted in the period but staffed no appointment (e.g.
        // reception) still appear, with zero appointment figures.
        for (const a of activity ?? []) {
          if (rows.has(a.userId)) continue;
          rows.set(a.userId, {
            userId: a.userId,
            name: a.name,
            appointments: 0,
            completedAppointments: 0,
            cancelledAppointments: 0,
            noShowAppointments: 0,
            noShowRate: null,
            revenue: 0,
            avgRating: null,
            clients: 0,
            activities: a.activities,
          });
        }

        const data = [...rows.values()].sort(
          (a, b) =>
            b.appointments - a.appointments ||
            (b.activities ?? 0) - (a.activities ?? 0) ||
            (a.name ?? '').localeCompare(b.name ?? ''),
        );

        return {
          ...this.advanced.envelope(from, to, scope.branchId, currency, tz),
          staff: { total: roles.total, byRole: roles.byRole },
          activitiesIncluded: includeActivity,
          empty: data.length === 0,
          data,
          totals: {
            appointments: data.reduce((s, r) => s + r.appointments, 0),
            completedAppointments: data.reduce(
              (s, r) => s + r.completedAppointments,
              0,
            ),
            revenue: data.reduce((s, r) => s + r.revenue, 0),
            activities: includeActivity
              ? data.reduce((s, r) => s + (r.activities ?? 0), 0)
              : null,
          },
        };
      },
    );
  }

  // ───────────────────────────── Customers ───────────────────────────────── //

  private periodView(
    raw: CustomerPeriodRaw,
    clinicWide: boolean,
  ): CustomerPeriodView {
    return {
      newCustomers: clinicWide ? raw.newCustomers : null,
      activeCustomers: raw.activeCustomers,
      engagedCustomers: raw.engagedCustomers,
      newCustomersBooked: clinicWide ? raw.newCustomersBooked : null,
    };
  }

  async customersOverview(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryAdvancedAnalyticsDto,
  ) {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.advanced.resolveScope(
      tenantId,
      user,
      dto.branchId,
    );
    const clinicWide = !scope.branchId;

    return this.cache.wrap(
      tenantId,
      CACHE_NS.DASHBOARD,
      `people-customers:${from}:${to}:${scope.branchId ?? 'ALL'}`,
      async () => {
        const [{ currency }, { start, end, tz }] = await Promise.all([
          this.aggregation.resolveReportingCurrency(tenantId),
          this.instants(tenantId, from, to),
        ]);
        const { priorFrom, priorTo } = priorPeriod(from, to);
        const prior = await this.instants(tenantId, priorFrom, priorTo);

        const [current, previous, total, tagDistribution] = await Promise.all([
          this.people.customerPeriod(tenantId, scope.branchId, start, end),
          this.people.customerPeriod(
            tenantId,
            scope.branchId,
            prior.start,
            prior.end,
          ),
          // Customers belong to the clinic, not a branch — these two are
          // omitted for a branch-pinned view instead of smearing the
          // clinic-wide figure onto it (see the aggregation-service docblock).
          clinicWide ? this.people.totalCustomers(tenantId) : null,
          clinicWide ? this.people.tagDistribution(tenantId) : null,
        ]);

        const rate = (n: number, d: number | null): number | null =>
          d && d > 0 ? roundRatio(n / d) : null;

        return {
          ...this.advanced.envelope(from, to, scope.branchId, currency, tz),
          previousRange: { from: priorFrom, to: priorTo },
          totalCustomers: total,
          current: this.periodView(current, clinicWide),
          previous: this.periodView(previous, clinicWide),
          rates: {
            // Share of the whole customer base that booked in the period.
            bookingRate: rate(current.activeCustomers, total),
            // Of customers who joined in the period, the share that booked.
            newCustomerBookingRate: clinicWide
              ? rate(current.newCustomersBooked, current.newCustomers)
              : null,
          },
          tags: tagDistribution
            ? {
                data: tagDistribution.tags,
                tagged: tagDistribution.tagged,
                untagged: Math.max((total ?? 0) - tagDistribution.tagged, 0),
              }
            : null,
        };
      },
    );
  }
}
