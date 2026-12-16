import { Injectable } from '@nestjs/common';
import { platformBillingCurrency } from '../platform/platform-currency';
import { DataSource, EntityManager } from 'typeorm';

import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { SubscriptionInvoiceKind } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { SystemSettingService } from '../platform/system-setting.service';
import { SettingKey } from '../platform/settings.registry';
import { isOfferedAddon } from '../resource-pricing/sellable-resource.registry';
import {
  PlanFitEvaluation,
  PlanFitHoldings,
  evaluatePlanFit,
  readCurrentHoldings,
  readEntitlements,
} from './plan-fit';
import type { PlanFitResourceKey } from './plan-fit.resources';
import { isSelfSubscribablePlan } from './plan-visibility';

/** A way to bring one exceeded resource back inside its limit. */
export type PlanFitResolution = 'upgrade' | 'addon' | 'reduce';

export interface PlanFitResource extends Omit<
  PlanFitEvaluation,
  'limitColumn'
> {
  /** Bought but not yet confirmed by payment: shown, never counted. */
  pendingAddonUnits: number;
  /** Empty unless the resource is exceeded. */
  resolutions: PlanFitResolution[];
}

export interface PlanFitCandidate {
  planId: string;
  name: string;
  price: number;
  currency: string;
  billingCycle: string;
  /** Effective limit this tenant would have on the plan; null = unlimited. */
  limits: Partial<Record<PlanFitResourceKey, number | null>>;
}

export interface PlanFitReport {
  planId: string;
  planName: string;
  fits: boolean;
  evaluatedAt: string;
  resources: PlanFitResource[];
  exceeded: PlanFitResourceKey[];
  /** Plans the clinic can pick that fit EVERY resource, cheapest first. */
  upgradeCandidates: PlanFitCandidate[];
}

export interface PlanFitOptions {
  /** Read inside the caller's transaction. */
  manager?: EntityManager;
  /** The open invoice that would pay for the plan, if any. */
  invoiceId?: string;
}

/** The invoice kinds whose payment makes a plan active. */
const ACTIVATING_INVOICE_KINDS: ReadonlySet<string> = new Set<string>([
  SubscriptionInvoiceKind.INITIAL,
  SubscriptionInvoiceKind.UPGRADE,
  SubscriptionInvoiceKind.REACTIVATION,
]);

type Db = DataSource | EntityManager;

/**
 * The clinic-facing plan-fit report: what the tenant holds against what `plan`
 * would effectively allow it, and what it can do about any excess.
 *
 * Every figure is read here from the server's own records; callers supply only
 * the tenant (from `TenantContextService`) and a plan they have already
 * authorised that tenant to see. It decides nothing about access, which stays
 * with `AccessControlService`.
 */
@Injectable()
export class PlanFitService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly platformSettings: SystemSettingService,
  ) {}

  /**
   * The activation gate: refuses (422 `PLAN_USAGE_EXCEEDED`) unless what the
   * clinic holds fits `plan`. Call it before a plan becomes active, or before
   * money is taken for one.
   */
  async assertActivatable(
    tenantId: string,
    plan: SubscriptionPlan,
    options: PlanFitOptions = {},
  ): Promise<void> {
    const report = await this.report(tenantId, plan, options);
    if (report.fits) return;
    throw new AppError(ErrorCode.PLAN_USAGE_EXCEEDED, {
      publicContext: {
        planId: plan.id,
        exceeded: report.resources.filter((r) => r.status === 'exceeded'),
      },
    });
  }

  /**
   * The gate for a payment about to be taken. Only an invoice that ACTIVATES a
   * plan is checked: a renewal bills the plan already in force, whose caps the
   * create paths enforce. `invoice` must be one the caller loaded for `tenantId`.
   */
  async assertInvoiceActivatable(
    tenantId: string,
    invoice: Pick<
      SubscriptionInvoice,
      'id' | 'kind' | 'target_plan_id' | 'subscription_id'
    >,
  ): Promise<void> {
    if (!invoice.kind || !ACTIVATING_INVOICE_KINDS.has(invoice.kind)) return;
    const planId =
      invoice.target_plan_id ??
      (await this.subscribedPlanId(tenantId, invoice.subscription_id));
    const plan = planId
      ? await this.dataSource
          .getRepository(SubscriptionPlan)
          .findOne({ where: { id: planId } })
      : null;
    // Fail closed: a payment whose plan cannot be checked is not taken.
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    await this.assertActivatable(tenantId, plan, { invoiceId: invoice.id });
  }

  /**
   * The resources of `plan` the clinic is over: the gate's own answer without
   * the rest of the report, for a check made while holding locks.
   */
  async exceeded(
    tenantId: string,
    plan: SubscriptionPlan,
    options: PlanFitOptions = {},
  ): Promise<PlanFitEvaluation[]> {
    const { evaluated } = await this.evaluate(tenantId, plan, options);
    return evaluated.filter((r) => r.status === 'exceeded');
  }

  async report(
    tenantId: string,
    plan: SubscriptionPlan,
    options: PlanFitOptions = {},
  ): Promise<PlanFitReport> {
    const { manager } = options;
    const db: Db = manager ?? this.dataSource;
    const { holdings, evaluated } = await this.evaluate(
      tenantId,
      plan,
      options,
    );
    const exceeded = evaluated
      .filter((r) => r.status === 'exceeded')
      .map((r) => r.resource);

    // Nothing below is needed, or queried, when the plan fits.
    const others = exceeded.length
      ? (await this.selectablePlans(db, plan.id)).map((other) => ({
          plan: other,
          resources: evaluatePlanFit(other, holdings),
        }))
      : [];
    const buyable = exceeded.length
      ? await this.buyableAddons(db)
      : new Set<string>();
    const pending = await this.pendingAddonUnits(db, tenantId);

    const resources = evaluated.map((evaluation): PlanFitResource => {
      const resolutions: PlanFitResolution[] = [];
      if (evaluation.status === 'exceeded') {
        const raisedByAPlan = others.some((o) =>
          o.resources.some(
            (r) =>
              r.resource === evaluation.resource && r.status !== 'exceeded',
          ),
        );
        if (raisedByAPlan) resolutions.push('upgrade');
        if (this.addonHelps(evaluation, buyable)) resolutions.push('addon');
        if (evaluation.managePaths.length > 0) resolutions.push('reduce');
      }
      const { limitColumn: _internal, ...visible } = evaluation;
      return {
        ...visible,
        pendingAddonUnits: pending.get(evaluation.resource) ?? 0,
        resolutions,
      };
    });

    const fitting = others.filter((o) =>
      o.resources.every((r) => r.status !== 'exceeded'),
    );
    return {
      planId: plan.id,
      planName: plan.name,
      fits: exceeded.length === 0,
      evaluatedAt: new Date().toISOString(),
      resources,
      exceeded,
      upgradeCandidates: await this.candidates(fitting, manager),
    };
  }

  private async evaluate(
    tenantId: string,
    plan: SubscriptionPlan,
    { manager, invoiceId }: PlanFitOptions,
  ): Promise<{
    holdings: PlanFitHoldings;
    evaluated: PlanFitEvaluation[];
  }> {
    const db: Db = manager ?? this.dataSource;
    const holdings = await this.holdings(db, tenantId, manager);
    // Capacity on the invoice about to be paid belongs to this plan's activation
    // only: choosing another plan re-quotes, so candidates are judged without it.
    const evaluated = evaluatePlanFit(
      plan,
      invoiceId
        ? await this.withInvoiceCapacity(db, tenantId, invoiceId, holdings)
        : holdings,
    );
    return { holdings, evaluated };
  }

  private async holdings(
    db: Db,
    tenantId: string,
    manager?: EntityManager,
  ): Promise<PlanFitHoldings> {
    const current = await readCurrentHoldings(db, tenantId);
    const entitlements = await readEntitlements(db, tenantId);
    const quotaGb = await this.platformSettings.getTyped<number>(
      SettingKey.TENANT_QUOTA_GB,
      manager,
    );
    return {
      current,
      ...entitlements,
      platformStorageBytes: quotaGb * 1024 * 1024 * 1024,
    };
  }

  /**
   * Invoices issued before the gate may charge for capacity the trial used over
   * the plan; applying one grants it, so it counts while that invoice is unpaid
   * or its payment is held.
   */
  private async withInvoiceCapacity(
    db: Db,
    tenantId: string,
    invoiceId: string,
    holdings: PlanFitHoldings,
  ): Promise<PlanFitHoldings> {
    const rows: Array<{ item_key: string; units: string }> = await db.query(
      `SELECT l.item_key, SUM(l.overage) AS units
         FROM "subscription_invoice_lines" l
         JOIN "subscription_invoices" i ON i.id = l.invoice_id
        WHERE l.invoice_id = $1 AND i.tenant_id = $2
          AND (i.status <> 'PAID' OR i.held_at IS NOT NULL)
          AND l.kind = 'TRIAL_OVERAGE' AND l.item_kind = 'capacity'
        GROUP BY l.item_key`,
      [invoiceId, tenantId],
    );
    if (rows.length === 0) return holdings;
    const addon = new Map(holdings.addon);
    for (const row of rows) {
      addon.set(
        row.item_key,
        (addon.get(row.item_key) ?? 0) + Number(row.units),
      );
    }
    return { ...holdings, addon };
  }

  private async subscribedPlanId(
    tenantId: string,
    subscriptionId: string,
  ): Promise<string | null> {
    const rows: Array<{ planId: string }> = await this.dataSource.query(
      `SELECT "planId" FROM "subscriptions" WHERE id = $1 AND "tenantId" = $2`,
      [subscriptionId, tenantId],
    );
    return rows[0]?.planId ?? null;
  }

  /**
   * The public catalogue a clinic can pick from, without the evaluated plan.
   * Custom (negotiated) plans are never offered.
   */
  private async selectablePlans(
    db: Db,
    excludeId: string,
  ): Promise<SubscriptionPlan[]> {
    const plans = await db.getRepository(SubscriptionPlan).find({
      where: { is_active: true, is_custom: false },
      order: { price: 'ASC' },
    });
    return plans.filter((p) => p.id !== excludeId && isSelfSubscribablePlan(p));
  }

  /**
   * An add-on helps only when it is on sale and raises the cap that binds: it
   * cannot move the platform storage ceiling or the uploaded-files cap.
   */
  private addonHelps(
    evaluation: PlanFitEvaluation,
    buyable: ReadonlySet<string>,
  ): boolean {
    return (
      isOfferedAddon(evaluation.resource) &&
      buyable.has(evaluation.resource) &&
      evaluation.planLimit !== null &&
      (evaluation.bindingCap === undefined || evaluation.bindingCap === 'plan')
    );
  }

  /** Add-on keys with an active catalogue row and at least one package on sale. */
  private async buyableAddons(db: Db): Promise<Set<string>> {
    const rows: Array<{ item_key: string }> = await db.query(
      `SELECT DISTINCT c.item_key
         FROM "resource_price_catalog" c
         JOIN "resource_price_packages" p
           ON p.item_key = c.item_key AND p.is_active AND p.archived_at IS NULL
        WHERE c.is_active`,
    );
    return new Set(rows.map((r) => r.item_key));
  }

  private async pendingAddonUnits(
    db: Db,
    tenantId: string,
  ): Promise<Map<string, number>> {
    const rows: Array<{ item_key: string; units: string }> = await db.query(
      `SELECT item_key, SUM(delta_units) AS units
         FROM "resource_purchases"
        WHERE "tenantId" = $1 AND status = 'payment_processing'
        GROUP BY item_key`,
      [tenantId],
    );
    return new Map(rows.map((r) => [r.item_key, Number(r.units)]));
  }

  private async candidates(
    fitting: ReadonlyArray<{
      plan: SubscriptionPlan;
      resources: PlanFitEvaluation[];
    }>,
    manager?: EntityManager,
  ): Promise<PlanFitCandidate[]> {
    if (fitting.length === 0) return [];
    const currency = await platformBillingCurrency(
      this.platformSettings,
      manager,
    );
    return fitting.map(({ plan, resources }) => ({
      planId: plan.id,
      name: plan.name,
      price: Number(plan.price),
      currency,
      billingCycle: plan.billing_cycle,
      limits: Object.fromEntries(
        resources.map((r) => [r.resource, r.effectiveLimit]),
      ),
    }));
  }
}
