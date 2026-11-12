import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { SettingKey } from '../platform/settings.registry';
import { SystemSettingService } from '../platform/system-setting.service';
import {
  SELLABLE_RESOURCE_REGISTRY,
  type SellableResourceSpec,
} from '../resource-pricing/sellable-resource.registry';

import {
  monthsTouched,
  priceOverage,
  toMinor,
  type CatalogPrice,
  type ItemMeasure,
  type NotCharged,
  type OverageLine,
} from './activation-quote';
import { TenantTrialService } from './tenant-trial.service';
import { USAGE_METRIC_MAP, type UsageMetric } from './usage-metric';

export interface ActivationQuote {
  plan: { id: string; name: string; priceMinor: number };
  currency: string;
  /** Null when the clinic never had a trial window: nothing beyond the plan price. */
  trial: { startedAt: string; endsAt: string; measuredUntil: string } | null;
  /** Why the trial overage is not part of this quote (the plan price alone is). */
  overageSkipped: 'NO_TRIAL' | 'FREE_PLAN' | 'ALREADY_PAID' | null;
  lines: OverageLine[];
  notCharged: NotCharged[];
  overageMinor: number;
  totalMinor: number;
}

type Db = DataSource | EntityManager;

const num = (v: unknown): number => Number(v ?? 0) || 0;

/**
 * Measures a clinic's usage inside its free-trial window and prices it against
 * the chosen plan (SUB-04). Everything is derived on the SERVER from the clinic's
 * own rows — the client never supplies a figure, so the quote shown before
 * payment and the amount invoiced are the same computation.
 *
 * Sources (never a client number):
 *  - monthly meters: the LOWER of the platform meter (`subscription_usage` rows
 *    with no subscription — what the clinic consumed unsubscribed) over the months
 *    the window touches, and the exact figure from the clinic's own rows created
 *    inside the window. The lower one, because the meter is monthly and could
 *    include usage from before the window; the aim is to never overcharge.
 *  - counts / bytes: live totals, with how many were created inside the window.
 */
@Injectable()
export class TrialUsageService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantTrial: TenantTrialService,
    private readonly settings: SystemSettingService,
  ) {}

  /** The quote for subscribing `tenantId` to `plan` right now. */
  async quote(
    tenantId: string,
    plan: SubscriptionPlan,
    now: Date = new Date(),
    db: Db = this.dataSource,
  ): Promise<ActivationQuote> {
    const currency = await this.settings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    const priceMinor = toMinor(plan.price);
    const base = {
      plan: { id: plan.id, name: plan.name, priceMinor },
      currency,
      lines: [] as OverageLine[],
      notCharged: [] as NotCharged[],
      overageMinor: 0,
    };

    const window = await this.tenantTrial.getWindow(tenantId);
    if (!window) {
      return {
        ...base,
        trial: null,
        overageSkipped: 'NO_TRIAL',
        totalMinor: priceMinor,
      };
    }
    const measuredUntil = new Date(
      Math.min(window.endsAt.getTime(), now.getTime()),
    );
    const trial = {
      startedAt: window.startedAt.toISOString(),
      endsAt: window.endsAt.toISOString(),
      measuredUntil: measuredUntil.toISOString(),
    };

    if (priceMinor <= 0) {
      return {
        ...base,
        trial,
        overageSkipped: 'FREE_PLAN',
        totalMinor: priceMinor,
      };
    }
    // The trial is charged for ONCE: a clinic that already paid for anything has
    // had its trial settled (a later re-subscription must not bill it again).
    if (await this.hasPaidInvoice(tenantId, db)) {
      return {
        ...base,
        trial,
        overageSkipped: 'ALREADY_PAID',
        totalMinor: priceMinor,
      };
    }

    const [measures, catalog] = await Promise.all([
      this.measure(tenantId, plan, window.startedAt, measuredUntil, db),
      this.catalog(db),
    ]);
    const priced = priceOverage(measures, catalog, currency);
    return {
      ...base,
      trial,
      overageSkipped: null,
      lines: priced.lines,
      notCharged: priced.notCharged,
      overageMinor: priced.totalMinor,
      totalMinor: priceMinor + priced.totalMinor,
    };
  }

  // ───────────────────────────── reads ───────────────────────────── //

  private async hasPaidInvoice(tenantId: string, db: Db): Promise<boolean> {
    const rows: unknown[] = await db.query(
      `SELECT 1 FROM "subscription_invoices"
        WHERE "tenant_id" = $1 AND "status" = 'PAID' LIMIT 1`,
      [tenantId],
    );
    return rows.length > 0;
  }

  /** Active, priced catalog rows by item key. Raw SQL: the catalog module imports this one. */
  private async catalog(db: Db): Promise<Map<string, CatalogPrice>> {
    const rows: Array<{
      item_key: string;
      unit_size: string;
      unit_price_minor: string;
      currency: string;
    }> = await db.query(
      `SELECT item_key, unit_size, unit_price_minor, currency
         FROM "resource_price_catalog" WHERE is_active = true`,
    );
    return new Map(
      rows.map((r) => [
        r.item_key,
        {
          itemKey: r.item_key,
          unitSize: num(r.unit_size),
          unitPriceMinor: num(r.unit_price_minor),
          currency: r.currency,
        },
      ]),
    );
  }

  private async measure(
    tenantId: string,
    plan: SubscriptionPlan,
    from: Date,
    to: Date,
    db: Db,
  ): Promise<ItemMeasure[]> {
    const limits = plan as unknown as Record<string, unknown>;
    const out: ItemMeasure[] = [];
    for (const spec of SELLABLE_RESOURCE_REGISTRY) {
      if (spec.eligibility !== 'sellable') continue;
      const raw = limits[spec.planColumn];
      const limit = raw === null || raw === undefined ? null : Number(raw);
      // Unlimited: nothing can be over it, so don't spend a query measuring it.
      if (limit === null) continue;

      if (spec.kind === 'credit') {
        const used = await this.windowUsage(tenantId, spec, from, to, db);
        out.push({
          itemKey: spec.itemKey,
          kind: 'credit',
          used,
          createdInWindow: 0,
          limit,
        });
      } else {
        const counted = await this.liveCount(
          tenantId,
          spec.itemKey,
          from,
          to,
          db,
        );
        if (!counted) continue;
        out.push({
          itemKey: spec.itemKey,
          kind: 'capacity',
          used: counted.live,
          createdInWindow: counted.createdInWindow,
          limit,
        });
      }
    }
    return out;
  }

  /** Metered usage inside the window — see the class doc for why it is the lower of two figures. */
  private async windowUsage(
    tenantId: string,
    spec: SellableResourceSpec,
    from: Date,
    to: Date,
    db: Db,
  ): Promise<number> {
    const metric = spec.meteredMetric as UsageMetric;
    const column = USAGE_METRIC_MAP[metric].usageColumn; // a constant from the registry, never input
    const meterRows: Array<{ used: string | null }> = await db.query(
      `SELECT COALESCE(SUM("${column}"), 0) AS used
         FROM "subscription_usage"
        WHERE "tenant_id" = $1 AND "subscription_id" IS NULL
          AND "period_month" = ANY($2::text[])`,
      [tenantId, monthsTouched(from, to)],
    );
    const metered = num(meterRows[0]?.used);
    const exact = await this.exactWindowUsage(tenantId, metric, from, to, db);
    return exact === null ? metered : Math.min(metered, exact);
  }

  private async exactWindowUsage(
    tenantId: string,
    metric: UsageMetric,
    from: Date,
    to: Date,
    db: Db,
  ): Promise<number | null> {
    const p = [tenantId, from, to];
    const one = async (sql: string): Promise<number> =>
      num(((await db.query(sql, p)) as Array<{ n: string | null }>)[0]?.n);

    switch (metric) {
      case 'APPOINTMENTS':
        return one(
          `SELECT count(*) AS n FROM "appointments"
            WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3`,
        );
      case 'CAMPAIGNS':
        return one(
          `SELECT count(*) AS n FROM "campaigns"
            WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3`,
        );
      case 'AI_TOKENS':
        return one(
          `SELECT COALESCE(SUM(tokens_used), 0) AS n FROM "ai_messages"
            WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3`,
        );
      case 'WHATSAPP_MESSAGES': {
        const [sessions, notifications] = await Promise.all([
          one(
            `SELECT count(*) AS n FROM "messages"
              WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3
                AND sender_type IN ('AGENT', 'BOT')`,
          ),
          one(
            `SELECT count(*) AS n FROM "notification_logs"
              WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3
                AND lower(channel) LIKE 'whatsapp%'`,
          ),
        ]);
        return sessions + notifications;
      }
      default:
        return null;
    }
  }

  /** Live total now and how many were created inside the window; null = not measurable here. */
  private async liveCount(
    tenantId: string,
    itemKey: string,
    from: Date,
    to: Date,
    db: Db,
  ): Promise<{ live: number; createdInWindow: number } | null> {
    // table + the expression counted + a soft-delete filter — all constants.
    const sources: Record<
      string,
      { table: string; value: string; live: string }
    > = {
      branches: { table: 'branches', value: '1', live: '"deleted_at" IS NULL' },
      employees: { table: 'users', value: '1', live: '"deleted_at" IS NULL' },
      customers: {
        table: 'customers',
        value: '1',
        live: '"deleted_at" IS NULL',
      },
      knowledgeBaseFiles: {
        table: 'ai_knowledge_bases',
        value: '1',
        live: 'TRUE',
      },
      uploadedFiles: {
        table: 'file_uploads',
        value: 'COALESCE(file_size, 0)',
        live: 'TRUE',
      },
      trainingFiles: {
        table: 'ai_training_files',
        value: 'COALESCE(file_size, 0)',
        live: 'TRUE',
      },
    };
    const src = sources[itemKey];
    if (!src) return null;
    const rows: Array<{ live: string | null; created: string | null }> =
      await db.query(
        `SELECT COALESCE(SUM(${src.value}), 0) AS live,
              COALESCE(SUM(${src.value}) FILTER (WHERE created_at >= $2 AND created_at < $3), 0) AS created
         FROM "${src.table}"
        WHERE "tenantId" = $1 AND ${src.live}`,
        [tenantId, from, to],
      );
    return { live: num(rows[0]?.live), createdInWindow: num(rows[0]?.created) };
  }
}
