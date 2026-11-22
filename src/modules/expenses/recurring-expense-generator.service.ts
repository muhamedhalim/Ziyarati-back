import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { toCents } from '../../common/utils/money.util';
import { todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { recordTransition } from '../finance-periods/finance-transitions';
import { assertFinancialDateOpen } from '../finance-periods/period-lock';
import { insertExpense, planAllocation, type AllocationRequest } from './expense-core';
import {
  dueOccurrences,
  recurringSourceKey,
  type RuleSchedule,
} from './recurring-schedule';

type RuleRow = {
  id: string;
  tenantId: string;
  categoryId: string;
  amount: string;
  currency: string;
  payee: string;
  description: string | null;
  branchId: string | null;
  allocations: AllocationRequest['allocations'] | null;
  frequency: RuleSchedule['frequency'];
  day_of_period: number;
  start_on: string | Date;
  end_on: string | Date | null;
  last_generated_period: string | null;
};

const dateOnly = (v: string | Date | null): string | null => {
  if (v === null) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
};

export interface RecurringRunSummary {
  rules: number;
  created: number;
  skipped: number;
  failed: number;
}

/** Rules read per round-trip. The run walks them in id order, so a slow tenant never starves the rest. */
const BATCH = 200;

/**
 * The daily recurring-expense generator (T079, FR-014). Creates ONE expense per
 * rule-period — including after retries or a missed day — because each
 * occurrence is its own transaction keyed `recurring:{rule}:{period}`: a second
 * run finds the key and writes nothing. A period that is already closed shifts to
 * the first open month and keeps `original_incurred_on` (SC-009). A failure in
 * one rule never stops the others.
 */
@Injectable()
export class RecurringExpenseGeneratorService {
  private readonly logger = new Logger(RecurringExpenseGeneratorService.name);

  constructor(private readonly dataSource: DataSource) {}

  async run(now: Date = new Date()): Promise<RecurringRunSummary> {
    const summary: RecurringRunSummary = { rules: 0, created: 0, skipped: 0, failed: 0 };
    // Per-tenant reporting timezone, read once per tenant per run.
    const zones = new Map<string, string>();
    let afterId = '00000000-0000-0000-0000-000000000000';

    for (;;) {
      // One statement per batch: ACTIVE rules that have started (the real "due" test is the calendar).
      const rules = (await this.dataSource.query(
        `SELECT "id", "tenantId", "categoryId", "amount", "currency", "payee", "description",
                "branchId", "allocations", "frequency", "day_of_period", "start_on", "end_on",
                "last_generated_period"
           FROM "recurring_expense_rules"
          WHERE "status" = 'ACTIVE' AND "start_on" <= (now() AT TIME ZONE 'UTC')::date + 1
            AND "id" > $1
          ORDER BY "id" LIMIT ${BATCH}`,
        [afterId],
      )) as RuleRow[];
      if (rules.length === 0) break;
      afterId = rules[rules.length - 1].id;

      for (const rule of rules) {
        summary.rules += 1;
        try {
          let tz = zones.get(rule.tenantId);
          if (!tz) {
            tz = await queryReportingTimezone(this.dataSource, rule.tenantId);
            zones.set(rule.tenantId, tz);
          }
          const today = todayInZone(tz, now);
          const occurrences = dueOccurrences(
            {
              frequency: rule.frequency,
              dayOfPeriod: rule.day_of_period,
              startOn: dateOnly(rule.start_on) as string,
              endOn: dateOnly(rule.end_on),
            },
            today,
            rule.last_generated_period,
          );
          for (const occurrence of occurrences) {
            const made = await this.generate(rule, occurrence);
            if (made === 'created') summary.created += 1;
            else summary.skipped += 1;
          }
        } catch (err) {
          summary.failed += 1;
          this.logger.error(
            `recurring rule ${rule.id} failed: ${(err as Error)?.message ?? err}`,
          );
        }
      }
      if (rules.length < BATCH) break;
    }
    return summary;
  }

  /** One rule-period in its own transaction. */
  private async generate(
    rule: RuleRow,
    occurrence: { period: string; date: string },
  ): Promise<'created' | 'skipped'> {
    return this.dataSource.transaction(async (m) => {
      // Re-read under the rule lock: a pause or end that landed since the batch read wins.
      const [locked] = (await m.query(
        `SELECT "status", "last_generated_period" FROM "recurring_expense_rules"
          WHERE "id" = $1 AND "tenantId" = $2 FOR UPDATE`,
        [rule.id, rule.tenantId],
      )) as Array<{ status: string; last_generated_period: string | null }>;
      if (!locked || locked.status !== 'ACTIVE') return 'skipped';

      const [category] = (await m.query(
        `SELECT "archived_at" FROM "expense_categories" WHERE "id" = $1 AND "tenantId" = $2`,
        [rule.categoryId, rule.tenantId],
      )) as Array<{ archived_at: Date | null }>;
      if (!category || category.archived_at) {
        this.logger.warn(`recurring rule ${rule.id}: its category is archived, ${occurrence.period} skipped`);
        return 'skipped';
      }

      const plan = planAllocation(toCents(rule.amount), {
        branchId: rule.branchId,
        allocations: rule.allocations ?? undefined,
      });
      // Automatic event: a closed month shifts forward, the original date is kept.
      const open = await assertFinancialDateOpen(m, rule.tenantId, occurrence.date, 'shift');
      const inserted = await insertExpense(m, {
        tenantId: rule.tenantId,
        categoryId: rule.categoryId,
        amountCents: toCents(rule.amount),
        currency: rule.currency.trim(),
        incurredOn: open.date,
        originalIncurredOn: open.originalDate,
        payee: rule.payee,
        description: rule.description,
        plan,
        source: 'RECURRING',
        recurringRuleId: rule.id,
        sourceKey: recurringSourceKey(rule.id, occurrence.period),
        createdByUserId: null,
      });
      if (inserted.created) {
        await recordTransition(m, rule.tenantId, {
          entityType: 'expense',
          entityId: inserted.id,
          fromStatus: null,
          toStatus: 'POSTED',
          actorId: null,
          metadata: { event: 'created', source: 'RECURRING', period: occurrence.period },
        });
        scheduleFinanceCacheBust(m, rule.tenantId);
      }
      if (
        !locked.last_generated_period ||
        occurrence.period > locked.last_generated_period
      ) {
        await m.query(
          `UPDATE "recurring_expense_rules" SET "last_generated_period" = $3, "updated_at" = now()
            WHERE "id" = $1 AND "tenantId" = $2`,
          [rule.id, rule.tenantId, occurrence.period],
        );
      }
      return inserted.created ? 'created' : 'skipped';
    });
  }
}
