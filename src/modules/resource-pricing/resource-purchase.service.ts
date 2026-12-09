import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Not, Repository } from 'typeorm';

import { ResourcePurchase } from '../../entities/ResourcePricing/ResourcePurchase';
import { ResourcePriceCatalog } from '../../entities/ResourcePricing/ResourcePriceCatalog';
import { ResourcePricePackage } from '../../entities/ResourcePricing/ResourcePricePackage';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import { SubscriptionStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { ResourceCatalogService } from './resource-catalog.service';
import { PlanLimitStatusService, PlanLimitStatus } from '../subscription-billing/plan-limit-status.service';
import { PlanLimitColumn } from '../subscription-billing/plan-limit-status.service';
import {
  ADDON_PACKAGE_UNIT,
  findSellableResource,
  isOfferedAddon,
} from './sellable-resource.registry';
import { assertSafeMinor, computeDeltaUnits, toBigInt } from './money';
import { countResource } from '../subscription-billing/resource-counts';
import { PaymentService } from '../payments/payment.service';
import { PAYMENT_PURPOSE } from '../payments/payments.constants';
import { CreateResourcePurchaseDto } from './dto/create-resource-purchase.dto';
import { PreviewResourcePurchaseDto } from './dto/preview-resource-purchase.dto';
import { QueryResourcePurchasesDto } from './dto/query-resource-purchases.dto';

const PG_UNIQUE_VIOLATION = '23505';

/**
 * Capacity add-ons whose "current usage" the owner add-on card shows. Counted
 * with the SAME shared rule the enforcement seams and usage dashboards use
 * (`resource-counts.ts`): branches/seats exclude soft-deleted rows, storage is
 * the server-measured storage ledger (never a client-declared size). Credit
 * add-ons are absent — their usage comes from `GET /usage/breakdown`.
 */
const CAPACITY_USAGE_KEYS = [
  'branches',
  'employees',
  'storageBytes',
  'whatsappNumbers',
] as const;

export interface PurchasePreview {
  itemKey: string;
  packageId: string;
  kind: string;
  /** The add-on's package unit (token, appointment, branch, campaign, seat, gigabyte). */
  packageUnit: string;
  /** The package size, in `packageUnit`. */
  packageQuantity: number;
  /** The package's total price as the admin set it — never computed from a quantity. */
  totalMinor: number;
  deltaUnits: number;
  currency: string;
  currentLimitStatus: PlanLimitStatus;
  currentLimit: number | null;
  resultingLimit: number | null;
}

export interface PurchaseResult {
  purchase: ResourcePurchase;
  redirectUrl?: string;
  paymentStatus?: string;
}

/**
 * Purchase preview/create/list/get (Phase 2.2, plan §16/§17/§20).
 *
 * `create()` takes NO price input — the total is always computed here, from
 * the catalog snapshot, never from the client. The inserted
 * `resource_purchases` row is then the SOLE input to everything downstream
 * (payment + Phase 2.3's entitlement listener); this service is the only
 * place that ever reads `resource_price_catalog` for a purchase.
 */
@Injectable()
export class ResourcePurchaseService {

  constructor(
    @InjectRepository(ResourcePurchase)
    private readonly purchases: Repository<ResourcePurchase>,
    @InjectRepository(Subscription)
    private readonly subscriptions: Repository<Subscription>,
    private readonly dataSource: DataSource,
    private readonly catalogService: ResourceCatalogService,
    private readonly limitStatus: PlanLimitStatusService,
    private readonly paymentService: PaymentService,
  ) {}

  /**
   * The backend-authoritative price/limit preview (plan §19 — "the frontend
   * never multiplies a price"). Every number the owner add-on UI shows comes
   * from this response.
   */
  async preview(tenantId: string, dto: PreviewResourcePurchaseDto): Promise<PurchasePreview> {
    const { item, pkg } = await this.catalogService.getBuyablePackage(dto.packageId);
    const { planLimitRaw, status } = await this.resolveTenantLimit(tenantId, item);
    this.assertFiniteLimit(item.item_key, status);

    const snap = this.computeSnapshot(item, pkg);
    const currentLimit = planLimitRaw == null ? null : Number(planLimitRaw);

    return {
      itemKey: item.item_key,
      packageId: pkg.id,
      kind: item.kind,
      packageUnit: snap.packageUnit,
      packageQuantity: Number(pkg.quantity),
      totalMinor: Number(snap.totalMinor),
      deltaUnits: Number(snap.deltaUnits),
      currency: pkg.currency,
      currentLimitStatus: status,
      currentLimit,
      resultingLimit: currentLimit == null ? null : currentLimit + Number(snap.deltaUnits),
    };
  }

  async create(
    tenantId: string,
    dto: CreateResourcePurchaseDto,
    actor: { id?: string; email?: string },
  ): Promise<PurchaseResult> {
    // Idempotent replay — a double-click with the SAME key returns the
    // existing purchase; no second row, no second charge.
    const existing = await this.findByKey(tenantId, dto.idempotencyKey);
    if (existing) return this.toResult(existing);

    const { item, pkg } = await this.catalogService.getBuyablePackage(dto.packageId);
    const { status } = await this.resolveTenantLimit(tenantId, item);
    this.assertFiniteLimit(item.item_key, status);

    // The snapshot: the package's quantity and the admin's total price, frozen
    // onto the purchase row. A package is one lot (quantity 1) whose size is the
    // raw units it grants and whose price is its total.
    const { totalMinor, deltaUnits } = this.computeSnapshot(item, pkg);

    let purchase: ResourcePurchase;
    try {
      purchase = await this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(ResourcePurchase);
        return repo.save(
          repo.create({
            tenant: { id: tenantId } as Tenant,
            purchasedBy: actor.id ? ({ id: actor.id } as User) : undefined,
            purchased_by_email: actor.email,
            catalogItem: { id: item.id } as ResourcePriceCatalog,
            package: { id: pkg.id } as ResourcePricePackage,
            package_quantity: pkg.quantity,
            item_key: item.item_key,
            kind: item.kind,
            unit_label: item.unit_label,
            unit_size: deltaUnits.toString(),
            quantity: 1,
            unit_price_minor: totalMinor.toString(),
            total_minor: totalMinor.toString(),
            delta_units: deltaUnits.toString(),
            currency: pkg.currency,
            status: 'payment_processing',
            idempotency_key: dto.idempotencyKey,
          }),
        );
      });
    } catch (err) {
      // Lost the (tenantId, idempotencyKey) unique race — another request
      // already created it; return the winner instead of a second row.
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        const winner = await this.findByKey(tenantId, dto.idempotencyKey);
        if (winner) return this.toResult(winner);
      }
      throw err;
    }

    // AFTER commit — the gateway call never happens inside a lock (mirrors
    // PaymentService.create's own two-phase discipline). `rp:${purchase.id}`
    // is unique under any scoping of `payments.idempotency_key` (per tenant
    // since migration 1730191900000), since purchase.id is a v4 UUID (plan §13).
    const totalMajor = Number(totalMinor) / 100;
    const { payment, redirectUrl } = await this.paymentService.create(
      tenantId,
      {
        amount: totalMajor,
        currency: pkg.currency,
        description: `${item.item_key} package × ${pkg.quantity}`,
        idempotencyKey: `rp:${purchase.id}`,
      },
      { purpose: PAYMENT_PURPOSE.ADDON },
    );

    // Race-safe link — only the first concurrent attempt wins, mirrors
    // BillingUpgradeService.accept()'s identical raw conditional UPDATE.
    await this.dataSource.query(
      `UPDATE "resource_purchases"
          SET "paymentId" = $1, payment_reference = $2, updated_at = now()
        WHERE id = $3 AND "paymentId" IS NULL`,
      [payment.id, payment.gateway_payment_id ?? null, purchase.id],
    );

    return { purchase, redirectUrl, paymentStatus: payment.status };
  }

  async list(tenantId: string, query: QueryResourcePurchasesDto) {
    const where: Record<string, unknown> = { tenant: { id: tenantId } };
    if (query.status) where.status = query.status;
    const [data, total] = await this.purchases.findAndCount({
      where,
      order: { created_at: 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * Live usage per capacity add-on (branches, seats, storage bytes), by the
   * shared count rule — the same figure the limit check refuses at.
   */
  async currentUsage(tenantId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const key of CAPACITY_USAGE_KEYS) {
      out[key] = await countResource(this.dataSource, tenantId, key);
    }
    return out;
  }

  async get(tenantId: string, id: string): Promise<ResourcePurchase> {
    const purchase = await this.purchases.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!purchase) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Purchase not found' });
    }
    return purchase;
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  private findByKey(tenantId: string, key: string): Promise<ResourcePurchase | null> {
    return this.purchases.findOne({
      where: { tenant: { id: tenantId }, idempotency_key: key },
      relations: { payment: true },
    });
  }

  private toResult(purchase: ResourcePurchase): PurchaseResult {
    const payment = purchase.payment as unknown as
      | { status?: string; metadata?: Record<string, unknown> }
      | undefined;
    return {
      purchase,
      redirectUrl: payment?.metadata?.redirect_url as string | undefined,
      paymentStatus: payment?.status,
    };
  }

  /**
   * Package → purchase snapshot. `totalMinor` IS the admin's package price
   * (never quantity × anything); `deltaUnits` converts the package quantity to
   * raw plan-column units (GB → bytes for storage, 1:1 otherwise).
   */
  private computeSnapshot(
    item: ResourcePriceCatalog,
    pkg: ResourcePricePackage,
  ): { totalMinor: bigint; deltaUnits: bigint; packageUnit: string } {
    if (!isOfferedAddon(item.item_key) || pkg.item_key !== item.item_key) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This add-on package is not available for purchase',
      });
    }
    const unit = ADDON_PACKAGE_UNIT[item.item_key];
    const totalMinor = toBigInt(pkg.total_price_minor);
    assertSafeMinor(totalMinor, 'total_minor');
    if (totalMinor <= 0n) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This add-on package has no valid price',
      });
    }
    return {
      totalMinor,
      deltaUnits: computeDeltaUnits(BigInt(unit.rawUnitsPerQuantity), toBigInt(pkg.quantity)),
      packageUnit: unit.unit,
    };
  }

  private assertFiniteLimit(itemKey: string, status: PlanLimitStatus): void {
    if (status !== 'finite') {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          status === 'unlimited'
            ? `Your plan's limit for "${itemKey}" is already unlimited — there is nothing to raise.`
            : `Your plan's limit for "${itemKey}" is not configured — contact support before purchasing.`,
      });
    }
  }

  /**
   * The PURCHASING TENANT'S OWN current plan status for this item — distinct
   * from the catalog publish gate's "at least one active plan somewhere"
   * check (Phase 2.1). A tenant already on an unlimited (or unconfigured)
   * plan for this column has nothing to raise, even if the item is globally
   * purchasable for tenants on other plans.
   */
  private async resolveTenantLimit(
    tenantId: string,
    item: ResourcePriceCatalog,
  ): Promise<{ planColumn: PlanLimitColumn; planLimitRaw: unknown; status: PlanLimitStatus }> {
    const spec = findSellableResource(item.item_key);
    if (!spec) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `"${item.item_key}" has no sellable-resource registry entry`,
      });
    }
    const subscription = await this.subscriptions.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      relations: { plan: true },
      order: { created_at: 'DESC' },
    });
    if (!subscription) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'No active subscription to raise a limit on',
      });
    }
    const planColumn = spec.planColumn as PlanLimitColumn;
    const status = this.limitStatus.resolve(subscription.plan, planColumn);
    const planLimitRaw = (subscription.plan as unknown as Record<string, unknown>)[planColumn];
    return { planColumn, planLimitRaw, status };
  }
}
