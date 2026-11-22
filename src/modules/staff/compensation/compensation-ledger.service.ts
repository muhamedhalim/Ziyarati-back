import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { fromCents, toCents } from '../../../common/utils/money.util';
import { todayInZone } from '../../analytics/analytics.constants';
import { queryReportingTimezone } from '../../analytics/reporting-timezone.sql';
import { readFinanceSettings } from '../../finance-periods/finance-settings';
import {
  queryDoctorCompensation,
  type DoctorCompensation,
  type DoctorCompensationArgs,
} from './compensation-totals.sql';
import {
  inclusiveDays,
  loadStaff,
  readClinicCurrency,
  ymd,
} from './compensation-core';

/** The longest statement window: 12 months (spec 018, T097). */
export const MAX_STATEMENT_DAYS = 366;

export interface StatementLine {
  id: string;
  kind:
    | 'EARNED'
    | 'REFUND_DEDUCTION'
    | 'PERIODIC'
    | 'MINIMUM_TOPUP'
    | 'ADJUSTMENT'
    | 'OPENING_BALANCE';
  amount: number;
  earnedOn: string;
  originalEarnedOn: string | null;
  branchId: string | null;
  appointmentId: string | null;
  appointmentServiceId: string | null;
  refundId: string | null;
  period: string | null;
  serviceName: string | null;
  reason: string | null;
  /** The stored calculation snapshot, never recomputed (FR-022a, SC-007). */
  snapshot: Record<string, unknown>;
}

export interface CompensationStatement {
  staff: { id: string; name: string | null };
  currency: string;
  from: string;
  to: string;
  /** False before the compensation go-live: every figure is then 0 and the UI says "not tracked". */
  tracked: boolean;
  trackingStartedAt: string | null;
  opening: number;
  earned: StatementLine[];
  deductions: StatementLine[];
  /** Manual adjustments and doctor opening balances. */
  adjustments: StatementLine[];
  /** Periodic amounts and minimum top-ups, with their covered days in the snapshot. */
  periodic: StatementLine[];
  payouts: Array<{
    id: string;
    amount: number;
    executedOn: string;
    isAdvance: boolean;
    executedAt: string;
  }>;
  /** Payout requests still awaiting the Owner (they reserve nothing). */
  requestedPayouts: Array<{
    id: string;
    amount: number;
    isAdvance: boolean;
    createdAt: string;
  }>;
  totals: {
    earned: number;
    deductions: number;
    adjustments: number;
    periodic: number;
    payouts: number;
  };
  closing: number;
  /** Lines that earned 0 for lack of a rule, and completed visits that have no entry yet (FR-020a). */
  unmatchedLines: Array<{
    appointmentId: string;
    appointmentServiceId: string | null;
    earnedOn: string | null;
    reason: 'NO_RULE' | 'CURRENCY_MISMATCH' | 'NO_AGREEMENT';
  }>;
  /** True when the window held more lines than the statement returns. */
  truncated: boolean;
  computedAt: string;
}

const LINE_LIMIT = 5000;
const money = (cents: number): number => fromCents(cents);

type EntryRow = {
  id: string;
  kind: StatementLine['kind'];
  amount: string;
  earned_on: string | Date;
  original_earned_on: string | Date | null;
  branchId: string | null;
  appointmentId: string | null;
  appointmentServiceId: string | null;
  refundId: string | null;
  period: string | null;
  snapshot: Record<string, unknown>;
  reason: string | null;
  service_name: string | null;
};

/**
 * THE read model of doctor compensation (spec 018, internal-hooks §2): totals,
 * statements and balances. Every figure is a sum of stored, append-only entries
 * and payouts — nothing is recalculated from agreements, so a statement
 * regenerated later is identical (SC-007). Only display names are read live.
 */
@Injectable()
export class CompensationLedgerService {
  constructor(private readonly dataSource: DataSource) {}

  /** `YYYY-MM-DD` today in the clinic's reporting timezone. */
  private async today(
    tenantId: string,
  ): Promise<{ tz: string; today: string }> {
    const tz = await queryReportingTimezone(this.dataSource, tenantId);
    return { tz, today: todayInZone(tz) };
  }

  // ─────────────────────────────── balances ──────────────────────────────── //

  /** Pending balance per doctor, for every doctor with an agreement, an entry or a payout (ONE grouped statement). */
  async balances(tenantId: string, asOf?: string) {
    const { tz, today } = await this.today(tenantId);
    const date = asOf ?? today;
    const currency = await readClinicCurrency(this.dataSource, tenantId);
    const settings = await readFinanceSettings(
      this.dataSource.manager,
      tenantId,
    );
    const rows = (await this.dataSource.query(
      `WITH e AS (
         SELECT "staffId", SUM("amount") AS amt, MAX("earned_on") AS last_on
           FROM "compensation_entries"
          WHERE "tenantId" = $1 AND "currency" = $2 AND "earned_on" <= $3::date
          GROUP BY "staffId"),
       p AS (
         SELECT "staffId",
                SUM("amount") FILTER (WHERE "status" = 'EXECUTED'
                                        AND ("executed_at" AT TIME ZONE $4)::date <= $3::date) AS paid,
                SUM("amount") FILTER (WHERE "status" = 'REQUESTED') AS requested,
                COUNT(*) FILTER (WHERE "status" = 'REQUESTED') AS requested_count
           FROM "compensation_payouts"
          WHERE "tenantId" = $1 AND "currency" = $2
          GROUP BY "staffId"),
       ag AS (
         SELECT DISTINCT "staffId" FROM "compensation_agreements" WHERE "tenantId" = $1)
       SELECT sp."id" AS "staffId", u."full_name" AS name,
              COALESCE(e.amt, 0) - COALESCE(p.paid, 0) AS pending,
              COALESCE(p.requested, 0) AS requested, COALESCE(p.requested_count, 0) AS requested_count,
              e.last_on, (ag."staffId" IS NOT NULL) AS has_agreement
         FROM "staff_profiles" sp
         LEFT JOIN "users" u ON u."id" = sp."user_id"
         LEFT JOIN e ON e."staffId" = sp."id"
         LEFT JOIN p ON p."staffId" = sp."id"
         LEFT JOIN ag ON ag."staffId" = sp."id"
        WHERE sp."tenantId" = $1
          AND (e."staffId" IS NOT NULL OR p."staffId" IS NOT NULL OR ag."staffId" IS NOT NULL)
        ORDER BY u."full_name" NULLS LAST, sp."id"`,
      [tenantId, currency, date, tz],
    )) as Array<{
      staffId: string;
      name: string | null;
      pending: string;
      requested: string;
      requested_count: string;
      last_on: string | Date | null;
      has_agreement: boolean;
    }>;
    return {
      currency,
      asOf: date,
      tracked: settings.compensationTrackingStartedAt !== null,
      trackingStartedAt:
        settings.compensationTrackingStartedAt?.toISOString() ?? null,
      data: rows.map((r) => ({
        staffId: r.staffId,
        name: r.name,
        pending: Number(r.pending),
        requestedPayouts: {
          count: Number(r.requested_count),
          amount: Number(r.requested),
        },
        lastEntryOn: r.last_on ? ymd(r.last_on) : null,
        hasAgreement: r.has_agreement,
      })),
      totalPending: fromCents(rows.reduce((a, r) => a + toCents(r.pending), 0)),
      computedAt: new Date().toISOString(),
    };
  }

  // ─────────────────────────────── statement ─────────────────────────────── //

  async statement(
    tenantId: string,
    staffId: string,
    range: { from?: string; to?: string },
  ): Promise<CompensationStatement> {
    const { tz, today } = await this.today(tenantId);
    const to = range.to ?? today;
    const from = range.from ?? `${to.slice(0, 7)}-01`;
    if (from > to) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'from must not be after to',
        publicContext: { field: 'from' },
      });
    }
    if (inclusiveDays(from, to) > MAX_STATEMENT_DAYS) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'A statement covers at most 12 months',
        publicContext: { field: 'to' },
      });
    }
    const staff = await loadStaff(this.dataSource, tenantId, staffId);
    const currency = await readClinicCurrency(this.dataSource, tenantId);
    const settings = await readFinanceSettings(
      this.dataSource.manager,
      tenantId,
    );

    const [openingRow, entries, payouts, requested, unmatched] =
      await Promise.all([
        this.dataSource.query(
          `SELECT (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_entries"
                  WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3
                    AND "earned_on" < $4::date)
              - (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_payouts"
                  WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3
                    AND "status" = 'EXECUTED'
                    AND ("executed_at" AT TIME ZONE $5)::date < $4::date) AS opening`,
          [tenantId, staffId, currency, from, tz],
        ) as Promise<Array<{ opening: string }>>,
        this.dataSource.query(
          `SELECT e."id", e."kind", e."amount", e."earned_on", e."original_earned_on", e."branchId",
                e."appointmentId", e."appointmentServiceId", e."refundId", e."period",
                e."snapshot", e."reason", svc."name" AS service_name
           FROM "compensation_entries" e
           LEFT JOIN "appointment_services" aps ON aps."id" = e."appointmentServiceId"
           LEFT JOIN "services" svc ON svc."id" = aps."serviceId"
          WHERE e."tenantId" = $1 AND e."staffId" = $2 AND e."currency" = $3
            AND e."earned_on" BETWEEN $4::date AND $5::date
          ORDER BY e."earned_on", e."created_at", e."id"
          LIMIT ${LINE_LIMIT + 1}`,
          [tenantId, staffId, currency, from, to],
        ) as Promise<EntryRow[]>,
        this.dataSource.query(
          `SELECT "id", "amount", "is_advance", "executed_at",
                ("executed_at" AT TIME ZONE $5)::date AS executed_on
           FROM "compensation_payouts"
          WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3 AND "status" = 'EXECUTED'
            AND ("executed_at" AT TIME ZONE $5)::date BETWEEN $4::date AND $6::date
          ORDER BY "executed_at", "id"`,
          [tenantId, staffId, currency, from, tz, to],
        ) as Promise<
          Array<{
            id: string;
            amount: string;
            is_advance: boolean;
            executed_at: Date;
            executed_on: string | Date;
          }>
        >,
        this.dataSource.query(
          `SELECT "id", "amount", "is_advance", "created_at"
           FROM "compensation_payouts"
          WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3 AND "status" = 'REQUESTED'
          ORDER BY "created_at", "id"`,
          [tenantId, staffId, currency],
        ) as Promise<
          Array<{
            id: string;
            amount: string;
            is_advance: boolean;
            created_at: Date;
          }>
        >,
        // Completed visits of the window that have NO compensation entry (no agreement
        // was in force, or they pre-date the migration script's catch-up): never silently 0.
        this.dataSource.query(
          `SELECT a."id", (a."completed_at" AT TIME ZONE $5)::date AS earned_on
           FROM "appointments" a
          WHERE a."tenantId" = $1 AND a."staffId" = $2 AND a."status" = 'COMPLETED'
            AND a."completed_at" >= (SELECT "compensation_tracking_started_at"
                                       FROM "tenant_finance_settings" WHERE "tenantId" = $1)
            AND (a."completed_at" AT TIME ZONE $5)::date BETWEEN $3::date AND $4::date
            AND EXISTS (SELECT 1 FROM "appointment_services" aps WHERE aps."appointmentId" = a."id")
            AND NOT EXISTS (SELECT 1 FROM "compensation_entries" e
                             WHERE e."tenantId" = a."tenantId" AND e."appointmentId" = a."id"
                               AND e."kind" = 'EARNED')
          ORDER BY a."completed_at"
          LIMIT 500`,
          [tenantId, staffId, from, to, tz],
        ) as Promise<Array<{ id: string; earned_on: string | Date }>>,
      ]);

    const truncated = entries.length > LINE_LIMIT;
    const lines: StatementLine[] = entries.slice(0, LINE_LIMIT).map((r) => ({
      id: r.id,
      kind: r.kind,
      amount: Number(r.amount),
      earnedOn: ymd(r.earned_on),
      originalEarnedOn: r.original_earned_on ? ymd(r.original_earned_on) : null,
      branchId: r.branchId,
      appointmentId: r.appointmentId,
      appointmentServiceId: r.appointmentServiceId,
      refundId: r.refundId,
      period: r.period,
      serviceName: r.service_name,
      reason: r.reason,
      snapshot: r.snapshot,
    }));
    const by = (...kinds: StatementLine['kind'][]) =>
      lines.filter((l) => kinds.includes(l.kind));
    const sum = (ls: StatementLine[]) =>
      ls.reduce((a, l) => a + toCents(l.amount), 0);

    const earned = by('EARNED');
    const deductions = by('REFUND_DEDUCTION');
    const adjustments = by('ADJUSTMENT', 'OPENING_BALANCE');
    const periodic = by('PERIODIC', 'MINIMUM_TOPUP');
    const paidCents = payouts.reduce((a, p) => a + toCents(p.amount), 0);
    const openingCents = toCents(openingRow[0]?.opening ?? 0);
    const closingCents =
      openingCents +
      sum(earned) +
      sum(deductions) +
      sum(adjustments) +
      sum(periodic) -
      paidCents;

    const unmatchedLines: CompensationStatement['unmatchedLines'] = [
      ...earned
        .filter((l) => l.snapshot?.unmatched === true)
        .map((l) => ({
          appointmentId: l.appointmentId as string,
          appointmentServiceId: l.appointmentServiceId,
          earnedOn: l.earnedOn as string | null,
          reason: (l.snapshot.unmatchedReason === 'CURRENCY_MISMATCH'
            ? 'CURRENCY_MISMATCH'
            : 'NO_RULE') as 'NO_RULE' | 'CURRENCY_MISMATCH',
        })),
      ...unmatched.map((u) => ({
        appointmentId: u.id,
        appointmentServiceId: null,
        earnedOn: ymd(u.earned_on) as string | null,
        reason: 'NO_AGREEMENT' as const,
      })),
    ];

    return {
      staff,
      currency,
      from,
      to,
      tracked: settings.compensationTrackingStartedAt !== null,
      trackingStartedAt:
        settings.compensationTrackingStartedAt?.toISOString() ?? null,
      opening: money(openingCents),
      earned,
      deductions,
      adjustments,
      periodic,
      payouts: payouts.map((p) => ({
        id: p.id,
        amount: Number(p.amount),
        executedOn: ymd(p.executed_on),
        isAdvance: p.is_advance,
        executedAt: p.executed_at.toISOString(),
      })),
      requestedPayouts: requested.map((p) => ({
        id: p.id,
        amount: Number(p.amount),
        isAdvance: p.is_advance,
        createdAt: p.created_at.toISOString(),
      })),
      totals: {
        earned: money(sum(earned)),
        deductions: money(sum(deductions)),
        adjustments: money(sum(adjustments)),
        periodic: money(sum(periodic)),
        payouts: money(paidCents),
      },
      closing: money(closingCents),
      unmatchedLines,
      truncated,
      computedAt: new Date().toISOString(),
    };
  }

  /** A doctor's payout history (own view and the Owner's per-doctor list share this). */
  async payoutHistory(tenantId: string, staffId: string) {
    const currency = await readClinicCurrency(this.dataSource, tenantId);
    const rows = (await this.dataSource.query(
      `SELECT "id", "amount", "currency", "is_advance", "status", "executed_at", "created_at"
         FROM "compensation_payouts"
        WHERE "tenantId" = $1 AND "staffId" = $2
        ORDER BY "created_at" DESC, "id" DESC
        LIMIT 200`,
      [tenantId, staffId],
    )) as Array<{
      id: string;
      amount: string;
      currency: string;
      is_advance: boolean;
      status: string;
      executed_at: Date | null;
      created_at: Date;
    }>;
    return {
      currency,
      data: rows.map((r) => ({
        id: r.id,
        amount: Number(r.amount),
        currency: r.currency.trim(),
        isAdvance: r.is_advance,
        status: r.status,
        executedAt: r.executed_at ? r.executed_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  }

  // ─────────────────────────────── totals ────────────────────────────────── //

  /** Doctor Compensation for a window: see {@link queryDoctorCompensation} (the ONE definition). */
  totals(
    tenantId: string,
    args: Omit<DoctorCompensationArgs, 'tenantId'>,
  ): Promise<DoctorCompensation> {
    return queryDoctorCompensation(this.dataSource, { tenantId, ...args });
  }
}
