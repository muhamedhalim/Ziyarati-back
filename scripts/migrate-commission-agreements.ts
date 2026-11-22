/**
 * OPERATIONAL script — turns the legacy commission RULES (`staff_commissions`) into
 * the first compensation AGREEMENT VERSION of each doctor (spec 018, T7, T094,
 * FR-020, US7 AC7), and — with `--catch-up` — records the compensation of visits
 * completed after the go-live that have no entry yet.
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN. Nothing is written without
 * `--apply`. Idempotent: a doctor that already has an agreement version is left
 * alone, and a visit that already has entries is never touched, so a second
 * `--apply` writes 0 rows.
 *
 *   npm run compensation:migrate-agreements                       # dry run, every clinic
 *   npm run compensation:migrate-agreements -- --tenant <uuid>
 *   npm run compensation:migrate-agreements -- --apply [--tenant <uuid>]
 *   npm run compensation:migrate-agreements -- --catch-up [--apply] [--tenant <uuid>]
 *
 * HOW (versions). Per doctor with legacy rules and NO agreement yet: version 1 is
 * effective on the clinic-local date of `compensation_tracking_started_at`, holds
 * the MOST RECENTLY CREATED rule per scope (the default rule, and one per service),
 * and has `source = MIGRATED`. Where several rules exist for one scope (the old
 * route let a doctor collect them), the chosen one is the latest and every
 * conflict is LISTED so the Owner can review it BEFORE `--apply`.
 *
 * HOW (catch-up). Visits COMPLETED after the tracking start by a doctor with an
 * agreement in force, with no EARNED entry, are recorded through the SAME function
 * the live hook uses (`recordCompensationForCompletedVisit`, same source keys), then
 * the SALES refunds already completed on them are replayed in completion order
 * (`recordCompensationRefundDeduction`). One transaction per visit.
 *
 * The connection comes from `DATABASE_URL` like every other script — CHECK THE
 * TARGET before `--apply`; never run it on production without sign-off.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../src/seed/data-source';
import { toCents } from '../src/common/utils/money.util';
import { todayInZone } from '../src/modules/analytics/analytics.constants';
import { queryReportingTimezone } from '../src/modules/analytics/reporting-timezone.sql';
import { CompensationAgreementsService } from '../src/modules/staff/compensation/compensation-agreements.service';
import {
  recordCompensationForCompletedVisit,
  recordCompensationRefundDeduction,
} from '../src/modules/staff/compensation/compensation-earning';
import { termValueUnits } from '../src/modules/staff/compensation/compensation-calc';

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Visits per catch-up page. */
export const CATCH_UP_BATCH = 200;

export interface RuleConflict {
  tenantId: string;
  staffId: string;
  scope: 'DEFAULT' | `SERVICE:${string}`;
  /** The rule version 1 takes (the most recently created). */
  chosenRuleId: string;
  ignoredRuleIds: string[];
}

export interface AgreementMigrationResult {
  tenants: number;
  /** Doctors with rules and no agreement: version 1 is (or would be) created. */
  doctors: number;
  /** Doctors skipped because they already have an agreement version. */
  alreadyHaveAgreement: number;
  created: number;
  conflicts: RuleConflict[];
}

export interface CatchUpResult {
  /** Visits completed after the go-live with no EARNED entry, by a doctor with an agreement in force. */
  visits: number;
  /** Visits for which entries were written (0 on a dry run). */
  recorded: number;
  /** Visits skipped, by reason (no agreement in force, not tracked, …). */
  skipped: Record<string, number>;
  /** Refund deductions written for the recorded visits. */
  deductions: number;
}

type RuleRow = {
  id: string;
  staffId: string;
  serviceId: string | null;
  commission_type: 'PERCENT' | 'FIXED';
  commission_value: string;
  created_at: Date;
};

const noopActivity = { record: async () => undefined };

export async function migrateCommissionAgreements(
  ds: DataSource,
  options: { apply: boolean; tenant?: string },
  log: (line: string) => void = () => undefined,
): Promise<AgreementMigrationResult> {
  const { apply, tenant } = options;
  if (tenant && !UUID_RE.test(tenant))
    throw new Error('--tenant must be a UUID');
  const result: AgreementMigrationResult = {
    tenants: 0,
    doctors: 0,
    alreadyHaveAgreement: 0,
    created: 0,
    conflicts: [],
  };
  const service = new CompensationAgreementsService(ds, noopActivity as never);

  const tenants: Array<{ tenantId: string; started: Date }> = await ds.query(
    `SELECT "tenantId", "compensation_tracking_started_at" AS started
       FROM "tenant_finance_settings"
      WHERE "compensation_tracking_started_at" IS NOT NULL
        AND ($1::uuid IS NULL OR "tenantId" = $1::uuid)
      ORDER BY "tenantId"`,
    [tenant ?? null],
  );

  for (const { tenantId, started } of tenants) {
    result.tenants++;
    const rules: RuleRow[] = await ds.query(
      `SELECT r."id", r."staffId", r."serviceId", r."commission_type", r."commission_value", r."created_at"
         FROM "staff_commissions" r
         JOIN "staff_profiles" sp ON sp."id" = r."staffId"
        WHERE sp."tenantId" = $1
        ORDER BY r."staffId", r."created_at" DESC, r."id" DESC`,
      [tenantId],
    );
    if (rules.length === 0) continue;
    const have = new Set(
      (
        (await ds.query(
          `SELECT DISTINCT "staffId" FROM "compensation_agreements" WHERE "tenantId" = $1`,
          [tenantId],
        )) as Array<{ staffId: string }>
      ).map((r) => r.staffId),
    );
    const tz = await queryReportingTimezone(ds, tenantId);
    const effectiveFrom = todayInZone(tz, started);

    const byStaff = new Map<string, RuleRow[]>();
    for (const r of rules)
      byStaff.set(r.staffId, [...(byStaff.get(r.staffId) ?? []), r]);

    for (const [staffId, own] of byStaff) {
      if (have.has(staffId)) {
        result.alreadyHaveAgreement++;
        continue;
      }
      result.doctors++;
      // Newest first (the query order): the first rule seen per scope wins.
      const chosen = new Map<string, RuleRow>();
      const ignored = new Map<string, string[]>();
      for (const r of own) {
        const scope = r.serviceId ? `SERVICE:${r.serviceId}` : 'DEFAULT';
        if (!chosen.has(scope)) chosen.set(scope, r);
        else ignored.set(scope, [...(ignored.get(scope) ?? []), r.id]);
      }
      for (const [scope, ids] of ignored) {
        result.conflicts.push({
          tenantId,
          staffId,
          scope: scope as RuleConflict['scope'],
          chosenRuleId: (chosen.get(scope) as RuleRow).id,
          ignoredRuleIds: ids,
        });
      }
      if (!apply) continue;

      await ds.transaction(async (m) => {
        const terms = [...chosen.values()].map((r) => {
          const kind =
            r.commission_type === 'PERCENT'
              ? ('PERCENT' as const)
              : ('FIXED_PER_LINE' as const);
          return {
            scope: r.serviceId ? ('SERVICE' as const) : ('DEFAULT' as const),
            serviceId: r.serviceId,
            kind,
            units: termValueUnits(kind, r.commission_value),
          };
        });
        const out = await service.createWithin(m, tenantId, {
          staffId,
          effectiveFrom,
          terms,
          periodicCents: null,
          minimumCents: null,
          reason: 'Migrated from the legacy commission rules',
          source: 'MIGRATED',
          actorId: null,
          keyHash: createHash('sha256')
            .update(`migrate:${tenantId}:${staffId}`)
            .digest('hex')
            .slice(0, 32),
          allowPast: true,
        });
        if (!out.replay) result.created++;
      });
    }
    log(`  … tenant ${tenantId}: ${result.doctors} doctor(s) examined so far`);
  }
  return result;
}

export async function catchUpCompensation(
  ds: DataSource,
  options: { apply: boolean; tenant?: string },
  log: (line: string) => void = () => undefined,
): Promise<CatchUpResult> {
  const { apply, tenant } = options;
  if (tenant && !UUID_RE.test(tenant))
    throw new Error('--tenant must be a UUID');
  const result: CatchUpResult = {
    visits: 0,
    recorded: 0,
    skipped: {},
    deductions: 0,
  };
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const visits: Array<{ id: string; tenantId: string; staffId: string }> =
      await ds.query(
        `SELECT a."id", a."tenantId", a."staffId"
         FROM "appointments" a
         JOIN "tenant_finance_settings" s ON s."tenantId" = a."tenantId"
        WHERE a."id" > $1::uuid AND a."status" = 'COMPLETED' AND a."staffId" IS NOT NULL
          AND s."compensation_tracking_started_at" IS NOT NULL
          AND a."completed_at" >= s."compensation_tracking_started_at"
          AND ($3::uuid IS NULL OR a."tenantId" = $3::uuid)
          AND EXISTS (SELECT 1 FROM "appointment_services" aps WHERE aps."appointmentId" = a."id")
          AND NOT EXISTS (SELECT 1 FROM "compensation_entries" e
                           WHERE e."tenantId" = a."tenantId" AND e."appointmentId" = a."id"
                             AND e."kind" = 'EARNED')
        ORDER BY a."id" LIMIT $2`,
        [after, CATCH_UP_BATCH, tenant ?? null],
      );
    if (visits.length === 0) break;
    after = visits[visits.length - 1].id;

    for (const v of visits) {
      if (!apply) {
        // Dry run: only count the visits an agreement already covers.
        const [hit] = await ds.query(
          `SELECT 1 AS ok FROM "compensation_agreements" WHERE "tenantId" = $1 AND "staffId" = $2 LIMIT 1`,
          [v.tenantId, v.staffId],
        );
        if (hit) result.visits++;
        else
          result.skipped.NO_AGREEMENT = (result.skipped.NO_AGREEMENT ?? 0) + 1;
        continue;
      }
      await ds.transaction(async (m) => {
        const out = await recordCompensationForCompletedVisit(
          m,
          v.tenantId,
          v.id,
          null,
        );
        if (out.written === 0) {
          const why = out.skipped ?? 'NOTHING';
          result.skipped[why] = (result.skipped[why] ?? 0) + 1;
          return;
        }
        result.visits++;
        result.recorded++;
        // The SALES refunds that completed before the catch-up, in completion order.
        const refunds: Array<{
          id: string;
          amount: string;
          completed_at: Date;
          invoice_effect: 'CREDIT' | 'RETURN' | null;
          appointmentId: string;
        }> = await m.query(
          `SELECT r."id", r."amount", COALESCE(r."completed_at", r."created_at") AS completed_at,
                  r."invoice_effect", p."appointmentId"
             FROM "refunds" r JOIN "payments" p ON p."id" = r."paymentId"
            WHERE r."tenantId" = $1 AND p."appointmentId" = $2 AND r."status" = 'SUCCEEDED'
            ORDER BY COALESCE(r."completed_at", r."created_at"), r."id"`,
          [v.tenantId, v.id],
        );
        for (const r of refunds) {
          const d = await recordCompensationRefundDeduction(
            m,
            v.tenantId,
            {
              id: r.id,
              amountCents: toCents(r.amount),
              completedAt: r.completed_at,
              invoiceEffect: r.invoice_effect,
            },
            { appointmentId: r.appointmentId },
          );
          result.deductions += d.written;
        }
      });
    }
    log(`  … ${result.visits} visit(s) examined`);
  }
  return result;
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const apply = process.argv.includes('--apply');
  const catchUp = process.argv.includes('--catch-up');
  const tenant = arg('tenant');

  const ds = await SeedDataSource.initialize();
  try {
    const target = `${ds.options.type}://${(ds.options as { host?: string }).host ?? '(url)'}/${
      (ds.options as { database?: string }).database ?? ''
    }`;
    console.log(`Target database: ${target}`);
    console.log(
      `Mode: ${catchUp ? 'compensation catch-up' : 'commission rules → agreement version 1'} — ${
        apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'
      }`,
    );
    if (tenant) console.log(`Tenant: ${tenant}`);
    const [{ ok }] = await ds.query(
      `SELECT to_regclass('public.compensation_agreements') IS NOT NULL AS ok`,
    );
    if (!ok) {
      console.log(
        '\ncompensation_agreements does not exist on this database yet — migration ' +
          '1730185800000 (Compensation) has not been applied.',
      );
      return;
    }

    if (catchUp) {
      const r = await catchUpCompensation(ds, { apply, tenant }, console.log);
      console.log(
        `\nCompleted visits after the go-live with no earned entry: ${r.visits + Object.values(r.skipped).reduce((a, b) => a + b, 0)}` +
          `\n  covered by an agreement:  ${r.visits}` +
          `\n  recorded:                 ${r.recorded}` +
          `\n  refund deductions written: ${r.deductions}` +
          `\n  skipped:                  ${JSON.stringify(r.skipped)}`,
      );
      console.log(
        apply
          ? '\nA second --apply records 0 visits.'
          : '\nDry run — nothing written. Re-run with --apply to write.',
      );
      return;
    }

    const r = await migrateCommissionAgreements(
      ds,
      { apply, tenant },
      console.log,
    );
    console.log(
      `\nClinics with compensation tracking: ${r.tenants}` +
        `\nDoctors to migrate (rules, no agreement yet): ${r.doctors}` +
        `\nDoctors skipped (already have an agreement): ${r.alreadyHaveAgreement}` +
        `\nRule conflicts (several rules for one scope — the latest wins): ${r.conflicts.length}`,
    );
    for (const c of r.conflicts.slice(0, 100)) {
      console.log(
        `    doctor ${c.staffId} (${c.scope}): takes rule ${c.chosenRuleId}, ignores ${c.ignoredRuleIds.join(', ')}`,
      );
    }
    if (r.conflicts.length > 100)
      console.log(`    … and ${r.conflicts.length - 100} more`);
    if (apply)
      console.log(
        `\nCreated: ${r.created} agreement version(s). A second --apply creates 0.`,
      );
    else
      console.log(
        '\nDry run — nothing written. Review the conflicts, then re-run with --apply.',
      );
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
