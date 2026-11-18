import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';

import { ResourcePriceCatalog } from '../../entities/ResourcePricing/ResourcePriceCatalog';
import { ResourcePricePackage } from '../../entities/ResourcePricing/ResourcePricePackage';
import { ResourcePriceChangeEvent } from '../../entities/ResourcePricing/ResourcePriceChangeEvent';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { User } from '../../entities/Auth&RBAC/User';
import { AppError, ErrorCode } from '../../common/errors';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PlanLimitStatusService } from '../subscription-billing/plan-limit-status.service';

import {
  ADDON_PACKAGE_UNIT,
  OFFERED_ADDON_ITEM_KEYS,
  findSellableResource,
  isOfferedAddon,
} from './sellable-resource.registry';
import { assertSafeMinor } from './money';
import { UpdateResourcePriceDto } from './dto/update-resource-price.dto';
import {
  CreateResourcePricePackageDto,
  UpdateResourcePricePackageDto,
} from './dto/resource-price-package.dto';
import { QueryResourcePriceHistoryDto } from './dto/query-resource-price-history.dto';

export interface ResourcePriceHistoryPage {
  data: ResourcePriceChangeEvent[];
  total: number;
  page: number;
  limit: number;
}

/** A catalog row as the admin page renders it: the fixed add-on plus its live packages. */
export type CatalogItemWithPackages = ResourcePriceCatalog & {
  packages: ResourcePricePackage[];
  package_unit: string;
};

const PG_UNIQUE_VIOLATION = '23505';

/** One admin-owned field change, queued for the audit trail alongside the save. */
interface FieldChange {
  field: string;
  from: string | null;
  to: string | null;
}

/**
 * Super-admin catalog control (Phase 2.1, plan §19/§21).
 *
 * "CRUD" here is really "RU" — item rows are never created or deleted by an
 * admin; `ResourceCatalogBootstrap` owns row lifecycle (one row per
 * sellable-resource registry entry, Phase 1.1). This service only ever
 * updates the ADMIN-OWNED columns (`unit_price_minor`, `min_quantity`,
 * `max_quantity`, `currency`, `sort_order`, `is_active`) — `item_key`/
 * `kind`/`unit_label`/`unit_size` are code-owned and untouchable here.
 *
 * Every write appends to `resource_price_change_events` (append-only,
 * mirrors `PlatformAdminAuditService`'s before/after shape but scoped to
 * this one table).
 */
@Injectable()
export class ResourceCatalogAdminService {
  constructor(
    @InjectRepository(ResourcePriceCatalog)
    private readonly catalog: Repository<ResourcePriceCatalog>,
    @InjectRepository(ResourcePriceChangeEvent)
    private readonly events: Repository<ResourcePriceChangeEvent>,
    @InjectRepository(ResourcePricePackage)
    private readonly packages: Repository<ResourcePricePackage>,
    @InjectRepository(SubscriptionPlan)
    private readonly plans: Repository<SubscriptionPlan>,
    private readonly limitStatus: PlanLimitStatusService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Full catalogue including inactive/unpriced rows — the admin's own view.
   * `item_key` is a stable secondary key: every bootstrapped item shares
   * `sort_order: 0` until an admin customises it, and Postgres does not
   * guarantee a stable order for ties — without this, the Pricing tab's row
   * order could shuffle on every refetch (observed while verifying this
   * page: repeated edits from the same click landed on different rows as
   * the table silently re-sorted underneath the admin).
   */
  async listAll(): Promise<CatalogItemWithPackages[]> {
    // Only the six offered add-on types (2026-11-18) — rows for any other
    // registry item stay in the table for history but are never shown.
    const items = await this.catalog.find({
      where: { item_key: In([...OFFERED_ADDON_ITEM_KEYS]) },
      order: { sort_order: 'ASC', item_key: 'ASC' },
    });
    const packages = await this.packages.find({
      where: { item_key: In([...OFFERED_ADDON_ITEM_KEYS]), archived_at: IsNull() },
      order: { sort_order: 'ASC', quantity: 'ASC' },
    });
    return items.map((item) => this.withPackages(item, packages));
  }

  /**
   * Paginated price-change audit trail (plan §19's "Price history" tab),
   * optionally scoped to one item. Every row is already a flat, display-ready
   * shape (`item_key`/`field`/`from_value`/`to_value`/`actor_email` are all
   * denormalised onto the event itself — see `ResourcePriceChangeEvent`), so
   * no join back to `resource_price_catalog` is needed to render a timeline.
   */
  async history(query: QueryResourcePriceHistoryDto): Promise<ResourcePriceHistoryPage> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [data, total] = await this.events.findAndCount({
      where: query.itemKey ? { item_key: query.itemKey } : {},
      order: { created_at: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data, total, page, limit };
  }

  async getByKey(itemKey: string): Promise<ResourcePriceCatalog> {
    const item = isOfferedAddon(itemKey)
      ? await this.catalog.findOne({ where: { item_key: itemKey } })
      : null;
    if (!item) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: `Catalog item "${itemKey}" not found`,
      });
    }
    return item;
  }

  /**
   * Coverage summary for the platform Pricing tab's badge — "Finite on 2 of
   * 5 active plans · 1 unlimited · 2 not configured" (plan §8/§19). Exposed
   * separately from `setActive` so the admin UI can show it BEFORE an
   * activation attempt, not only as a 422 reason after one.
   */
  async coverageFor(itemKey: string) {
    const spec = findSellableResource(itemKey);
    if (!spec) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: `"${itemKey}" has no sellable-resource registry entry`,
      });
    }
    const activePlans = await this.plans.find({ where: { is_active: true } });
    return this.limitStatus.coverage(activePlans, spec.planColumn as never);
  }

  /** Only `sort_order` is editable on the add-on itself — prices live on its packages. */
  async updatePrice(
    itemKey: string,
    dto: UpdateResourcePriceDto,
  ): Promise<ResourcePriceCatalog> {
    const item = await this.getByKey(itemKey);
    if (dto.sortOrder === undefined || dto.sortOrder === item.sort_order) return item;

    const before = item.sort_order;
    item.sort_order = dto.sortOrder;
    const actorId = this.actorId();
    item.updatedBy = actorId ? ({ id: actorId } as User) : undefined;
    const saved = await this.catalog.save(item);
    await this.recordChanges(saved, [
      { field: 'sort_order', from: String(before), to: String(dto.sortOrder) },
    ]);
    return saved;
  }

  // ───────────────────────────── Packages ───────────────────────────── //

  /**
   * Adds a package to a FIXED add-on type. The admin's quantity and total price
   * are stored exactly as given — no unit price, no derivation. The only
   * server-side rules: both positive safe integers (DTO + `assertSafeMinor`),
   * one live package per (add-on, quantity, currency), and the raw units the
   * package grants must stay a safe integer (storage GB → bytes).
   */
  async createPackage(
    itemKey: string,
    dto: CreateResourcePricePackageDto,
  ): Promise<ResourcePricePackage> {
    const item = await this.getByKey(itemKey);
    this.assertPackageNumbers(item.item_key, dto.quantity, dto.totalPriceMinor);
    const currency = dto.currency ?? item.currency;
    const actorId = this.actorId();

    let saved: ResourcePricePackage;
    try {
      saved = await this.packages.save(
        this.packages.create({
          catalogItem: { id: item.id } as ResourcePriceCatalog,
          item_key: item.item_key,
          quantity: String(dto.quantity),
          total_price_minor: String(dto.totalPriceMinor),
          currency,
          is_active: true,
          sort_order: dto.sortOrder ?? 0,
          updatedBy: actorId ? ({ id: actorId } as User) : undefined,
        }),
      );
    } catch (err) {
      throw this.mapUniqueViolation(err);
    }
    await this.recordChanges(item, [
      {
        field: 'package_created',
        from: null,
        to: this.describePackage(saved),
      },
    ]);
    return saved;
  }

  /**
   * Edits a live package. Safe for history: every purchase snapshots the
   * package's quantity and price onto its own row at checkout, and nothing
   * downstream re-reads this table.
   */
  async updatePackage(
    packageId: string,
    dto: UpdateResourcePricePackageDto,
  ): Promise<ResourcePricePackage> {
    const pkg = await this.getLivePackage(packageId);
    const item = await this.getByKey(pkg.item_key);
    const before = this.describePackage(pkg);
    const quantity = dto.quantity ?? Number(pkg.quantity);
    const totalPriceMinor = dto.totalPriceMinor ?? Number(pkg.total_price_minor);
    this.assertPackageNumbers(item.item_key, quantity, totalPriceMinor);

    pkg.quantity = String(quantity);
    pkg.total_price_minor = String(totalPriceMinor);
    if (dto.currency !== undefined) pkg.currency = dto.currency;
    if (dto.isActive !== undefined) pkg.is_active = dto.isActive;
    if (dto.sortOrder !== undefined) pkg.sort_order = dto.sortOrder;

    const after = this.describePackage(pkg);
    if (after === before && dto.sortOrder === undefined) return pkg;

    const actorId = this.actorId();
    pkg.updatedBy = actorId ? ({ id: actorId } as User) : undefined;
    let saved: ResourcePricePackage;
    try {
      saved = await this.packages.save(pkg);
    } catch (err) {
      throw this.mapUniqueViolation(err);
    }
    if (after !== before) {
      await this.recordChanges(item, [{ field: 'package_updated', from: before, to: after }]);
    }
    return saved;
  }

  /** Retires a package (soft — never a hard delete, so purchases keep their provenance). */
  async archivePackage(packageId: string): Promise<{ id: string; archived: true }> {
    const pkg = await this.getLivePackage(packageId);
    const item = await this.getByKey(pkg.item_key);
    pkg.archived_at = new Date();
    pkg.is_active = false;
    const actorId = this.actorId();
    pkg.updatedBy = actorId ? ({ id: actorId } as User) : undefined;
    await this.packages.save(pkg);
    await this.recordChanges(item, [
      { field: 'package_archived', from: this.describePackage(pkg), to: null },
    ]);
    return { id: pkg.id, archived: true };
  }

  /**
   * Activating REFUSES (422) unless the item is priced, structurally
   * sellable, and covered by at least one active plan (plan §8's publish
   * gate). Deactivating is always allowed — availability is never frozen,
   * mirroring `PlanAdminService.setActive`'s own asymmetry.
   */
  async setActive(itemKey: string, isActive: boolean): Promise<ResourcePriceCatalog> {
    const item = await this.getByKey(itemKey);
    if (isActive) {
      await this.assertPublishable(item);
    }
    if (item.is_active === isActive) return item;

    const before = item.is_active;
    item.is_active = isActive;
    const actorId = this.actorId();
    item.updatedBy = actorId ? ({ id: actorId } as User) : undefined;
    const saved = await this.catalog.save(item);
    await this.recordChanges(saved, [
      { field: 'is_active', from: String(before), to: String(isActive) },
    ]);
    return saved;
  }

  private async assertPublishable(item: ResourcePriceCatalog): Promise<void> {
    const spec = findSellableResource(item.item_key);
    if (!spec) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `"${item.item_key}" has no sellable-resource registry entry and cannot be activated`,
      });
    }
    if (spec.eligibility === 'blocked') {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Cannot activate "${item.item_key}": ${spec.blockedReason}`,
      });
    }
    const livePackages = await this.packages.count({
      where: { item_key: item.item_key, is_active: true, archived_at: IsNull() },
    });
    if (livePackages === 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Cannot activate "${item.item_key}": add at least one active package (quantity + total price) first`,
      });
    }

    const activePlans = await this.plans.find({ where: { is_active: true } });
    const coverage = this.limitStatus.coverage(activePlans, spec.planColumn as never);
    if (coverage.finite === 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Cannot activate "${item.item_key}": no active plan has a Finite limit for ${spec.planColumn} — there is nothing to raise.`,
        publicContext: coverage,
      });
    }
  }

  private async recordChanges(
    item: ResourcePriceCatalog,
    changes: FieldChange[],
  ): Promise<void> {
    const actorId = this.actorId();
    const actorEmail = this.tenantContext.getUser()?.email ?? undefined;
    for (const change of changes) {
      const eventData: Partial<ResourcePriceChangeEvent> = {
        catalogItem: { id: item.id } as ResourcePriceCatalog,
        item_key: item.item_key,
        field: change.field,
        from_value: change.from ?? undefined,
        to_value: change.to ?? undefined,
        actor: actorId ? ({ id: actorId } as User) : undefined,
        actor_email: actorEmail,
      };
      await this.events.save(this.events.create(eventData));
    }
  }

  private withPackages(
    item: ResourcePriceCatalog,
    all: ResourcePricePackage[],
  ): CatalogItemWithPackages {
    return Object.assign(item, {
      packages: all.filter((p) => p.item_key === item.item_key),
      package_unit: isOfferedAddon(item.item_key)
        ? ADDON_PACKAGE_UNIT[item.item_key].unit
        : item.unit_label,
    });
  }

  private async getLivePackage(packageId: string): Promise<ResourcePricePackage> {
    const pkg = await this.packages.findOne({
      where: { id: packageId, archived_at: IsNull() },
    });
    if (!pkg || !isOfferedAddon(pkg.item_key)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Package not found' });
    }
    return pkg;
  }

  private assertPackageNumbers(itemKey: string, quantity: number, totalPriceMinor: number): void {
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'Package quantity must be a positive whole number',
      });
    }
    if (!Number.isSafeInteger(totalPriceMinor) || totalPriceMinor <= 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'Package total price must be a positive amount',
      });
    }
    assertSafeMinor(BigInt(totalPriceMinor), `${itemKey}: total_price_minor`);
    if (isOfferedAddon(itemKey)) {
      const raw = BigInt(quantity) * BigInt(ADDON_PACKAGE_UNIT[itemKey].rawUnitsPerQuantity);
      if (raw > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, {
          message: 'Package quantity is too large',
        });
      }
    }
  }

  private describePackage(pkg: ResourcePricePackage): string {
    const state = pkg.is_active ? 'active' : 'inactive';
    return `${pkg.quantity} for ${pkg.total_price_minor} ${pkg.currency} minor (${state})`;
  }

  private mapUniqueViolation(err: unknown): unknown {
    if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
      return new AppError(ErrorCode.CONFLICT, {
        message: 'This add-on already has a package with the same quantity and currency',
      });
    }
    return err;
  }

  private actorId(): string | undefined {
    return this.tenantContext.getUser()?.id;
  }
}
