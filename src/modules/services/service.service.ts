import { toCents } from '../../common/utils/money.util';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CLINIC_CATALOG_EVENT } from '../../events/clinic-catalog.events';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  DataSource,
  FindOptionsWhere,
  ILike,
  In,
  LessThanOrEqual,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';

import { Service, PricingType } from '../../entities/Services/Service';
import { ServiceCategory } from '../../entities/Services/ServiceCategory';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppointmentStatus } from '../../entities/enums';
import { AppError, ErrorCode, isUniqueViolation } from '../../common/errors';
import { slugify, uniqueSlug } from '../../common/utils/slugify.util';

import { CreateServiceDto } from './dto/create-service.dto';
import { UpdateServiceDto } from './dto/update-service.dto';
import { QueryServicesDto } from './dto/query-services.dto';
import { LookupServicesDto } from './dto/lookup-services.dto';
import { AvailableServicesDto } from './dto/available-services.dto';
import { ServiceCategoryService } from './service-category.service';
import { categorySelectedSql } from './offerable-service.filter';
import {
  loadBranchPriceRows,
  offeredAtBranchSql,
  resolveBranchOffers,
  setServiceBranches,
} from './branch-catalog';
import { containsPattern } from '../../common/utils/like.util';
import {
  PromotionView,
  promotionState,
  promotionView,
  resolveEffectivePrice,
} from './service-pricing';
import { parsePlatformInstant } from '../scheduling/timezone.util';

/** Machine-readable reasons a promotion is refused (422 `publicContext.reason`). */
export const PROMOTION_REFUSAL = {
  INCOMPLETE: 'PROMOTION_INCOMPLETE',
  NO_BASE_PRICE: 'PROMOTION_REQUIRES_BASE_PRICE',
  NOT_BELOW_BASE: 'PROMOTION_PRICE_NOT_BELOW_BASE',
  NON_POSITIVE: 'PROMOTION_PRICE_NOT_POSITIVE',
  BAD_WINDOW: 'PROMOTION_END_NOT_AFTER_START',
  ENDED: 'PROMOTION_END_IN_PAST',
  BRANCH_PRICED: 'PROMOTION_BRANCH_PRICED_SERVICE',
  VARIABLE: 'PROMOTION_VARIABLE_PRICING',
} as const;

/** Aggregate catalog counts for dashboards (avoids paginated list queries). */
export interface ServiceStats {
  total: number;
  active: number;
  inactive: number;
  categories: number;
}

/** Terminal appointment states — a service in only these is safe to delete. */
const TERMINAL_APPOINTMENT_STATUSES = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

/**
 * Compact projection returned by the lookup endpoint (selectors / dropdowns).
 * Derived from the entity so the types never drift. NOTE: like everywhere in the
 * codebase, the decimal `base_price` is serialised as a string at runtime.
 */
export type ServiceLookupItem = Pick<
  Service,
  | 'id'
  | 'name'
  | 'duration_minutes'
  | 'base_price'
  | 'promo_price'
  | 'promo_starts_at'
  | 'promo_ends_at'
> &
  ServicePricing;

/**
 * Booking-selector row (`GET /services/available`): the lookup projection plus
 * what a booking form needs to render and gate a pick — the pricing type
 * (VARIABLE is not bookable at booking time) and the category path.
 */
export type BookableServiceItem = ServiceLookupItem &
  Pick<Service, 'pricing_type'> & {
    category?: {
      id: string;
      name: string;
      parent_id?: string | null;
      parent?: { id: string; name: string } | null;
    } | null;
  };

/**
 * Additive pricing view on every catalog response. `base_price` stays the
 * ORIGINAL price; `effective_price` is what a booking made now is charged
 * (clinic-wide — a branch price, when configured, still wins at booking).
 */
export interface ServicePricing {
  effective_price: number | null;
  promotion: PromotionView | null;
}

/** The branches a service is linked to; `null` = offered at every branch. */
export interface ServiceBranches {
  branch_ids: string[] | null;
}

/**
 * Decorates a service row with `effective_price` + `promotion`, evaluated at
 * `at`. With a `branchPrice` (the branch's own price row) that price governs and
 * no promotion applies — exactly what the booking write charges.
 */
export function withPricing<
  T extends Pick<
    Service,
    'base_price' | 'promo_price' | 'promo_starts_at' | 'promo_ends_at'
  >,
>(row: T, at: Date = new Date(), branchPrice?: number): T & ServicePricing {
  return Object.assign(row, {
    effective_price: resolveEffectivePrice(row, at, branchPrice).effectivePrice,
    promotion: branchPrice == null ? promotionView(row, at) : null,
  });
}

const LOOKUP_SELECT = {
  id: true,
  name: true,
  duration_minutes: true,
  base_price: true,
  promo_price: true,
  promo_starts_at: true,
  promo_ends_at: true,
} as const;

/**
 * Services — the central catalog of bookable offerings, and the single source of
 * truth consumed (read-only) by Appointments (price/duration snapshot) and Staff
 * (qualified-service assignment).
 *
 * Tenant isolation: every query filters `where: { tenant: { id: tenantId } }` and
 * the tenant always comes from TenantContext (never from input). Soft delete via
 * `deleted_at` — soft-deleting preserves historical `appointment_services`
 * snapshots and is therefore safe for past appointments. `name` is unique per
 * (non-deleted) tenant.
 *
 * DTO casing follows the project-wide convention: camelCase request fields are
 * mapped here to the entity's snake_case columns.
 */
@Injectable()
export class ServiceService {
  constructor(
    @InjectRepository(Service)
    private readonly services: Repository<Service>,
    @InjectRepository(AppointmentServiceEntity)
    private readonly appointmentServices: Repository<AppointmentServiceEntity>,
    @InjectRepository(StaffServiceEntity)
    private readonly staffServices: Repository<StaffServiceEntity>,
    private readonly categoriesSvc: ServiceCategoryService,
    private readonly dataSource: DataSource,
    private readonly events: EventEmitter2,
  ) {}

  /** Call after the write: listeners re-read the record. */
  private announceChange(tenantId: string, id: string): void {
    this.events.emit(CLINIC_CATALOG_EVENT.SERVICE_CHANGED, { tenantId, id });
  }

  /**
   * Marketplace BE-4 (T065) — assigns `public_slug` for a NEW service.
   * Pre-check narrows the candidate to this tenant's `base`/`base-%` rows;
   * the actual race-safety backstop is `create()`'s own retry-on-
   * `UQ_services_tenant_public_slug`-violation loop around the INSERT, since
   * two concurrent requests could both pass this pre-check for the same
   * candidate.
   */
  private async generatePublicSlug(
    tenantId: string,
    name: string,
  ): Promise<string> {
    const base = slugify(name, 'service');
    const rows: { public_slug: string }[] = await this.dataSource.query(
      `SELECT public_slug FROM services WHERE "tenantId" = $1 AND (public_slug = $2 OR public_slug LIKE $3)`,
      [tenantId, base, `${base}-%`],
    );
    const taken = new Set(rows.map((r) => r.public_slug));
    return uniqueSlug(base, (candidate) => taken.has(candidate));
  }

  /** `error` came from a `services` INSERT that violated a unique
   *  constraint — true only when it was specifically `public_slug`. */
  private isPublicSlugConflict(error: unknown): boolean {
    return (
      isUniqueViolation(error) &&
      (error as { constraint?: string }).constraint ===
        'UQ_services_tenant_public_slug'
    );
  }

  async create(
    tenantId: string,
    input: CreateServiceDto,
  ): Promise<Service & ServicePricing & ServiceBranches> {
    const dto = await this.applyCatalogSelection(tenantId, input);
    await this.assertNameUnique(tenantId, dto.name);
    const saved = await this.insertService(tenantId, dto);
    if (!saved) {
      // Lost a race on the (tenant, name) unique index after the pre-check passed.
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A service with this name already exists',
      });
    }
    return this.getDetails(tenantId, saved.id);
  }

  /**
   * Incremental-import variant of `create`: a name that already exists in this
   * clinic is SKIPPED (existing row untouched), not an error. The pre-check
   * covers the common case; the `UQ_services_tenant_name` unique index covers
   * concurrent writers. Only that exact violation means "already exists" —
   * every other error propagates.
   */
  async createIfAbsent(
    tenantId: string,
    dto: CreateServiceDto,
  ): Promise<{ created: true; service: Service } | { created: false }> {
    const existing = await this.services.findOne({
      where: { tenant: { id: tenantId }, name: dto.name },
      select: { id: true },
    });
    if (existing) return { created: false };
    const saved = await this.insertService(tenantId, dto);
    if (!saved) return { created: false };
    return {
      created: true,
      service: await this.findOneOrThrow(tenantId, saved.id),
    };
  }

  /** Inserts the row; returns undefined only when the (tenant, name) unique index rejected it. */
  private async insertService(
    tenantId: string,
    dto: CreateServiceDto,
  ): Promise<Service | undefined> {
    if (dto.categoryId)
      await this.assertCategoryUsable(tenantId, dto.categoryId);

    const MAX_SLUG_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt++) {
      const publicSlug = await this.generatePublicSlug(tenantId, dto.name);
      const service = this.services.create({
        tenant: { id: tenantId } as Tenant,
        category: dto.categoryId
          ? ({ id: dto.categoryId } as ServiceCategory)
          : undefined,
        name: dto.name,
        description: dto.description,
        duration_minutes: dto.durationMinutes,
        pricing_type: dto.pricingType ?? PricingType.FIXED,
        base_price: dto.basePrice,
        tax_treatment: dto.taxTreatment ?? 'STANDARD',
        ...this.recallColumns(dto, null),
        is_active: dto.isActive ?? true,
        public_slug: publicSlug,
      });
      // A new service has no branch PRICE yet (its links carry none).
      this.applyPromotion(service, dto, false);
      try {
        return await this.saveWithBranches(tenantId, service, dto.branchIds);
      } catch (error) {
        if (
          isUniqueViolation(error) &&
          (error as { constraint?: string }).constraint ===
            'UQ_services_tenant_name'
        ) {
          return undefined;
        }
        if (this.isPublicSlugConflict(error) && attempt < MAX_SLUG_ATTEMPTS) {
          continue;
        }
        throw error;
      }
    }
    throw new Error('Could not allocate a unique public slug for the service');
  }

  /** Saves the service and, when `branchIds` is given, its branch links — atomically. */
  private saveWithBranches(
    tenantId: string,
    service: Service,
    branchIds: string[] | null | undefined,
  ): Promise<Service> {
    if (branchIds === undefined) return this.services.save(service);
    return this.dataSource.transaction(async (manager) => {
      const saved = await manager.getRepository(Service).save(service);
      await setServiceBranches(manager, tenantId, saved.id, branchIds);
      return saved;
    });
  }

  async update(
    tenantId: string,
    id: string,
    input: UpdateServiceDto,
  ): Promise<Service & ServicePricing & ServiceBranches> {
    const service = await this.findOneOrThrow(tenantId, id);
    const dto = await this.applyCatalogSelection(tenantId, input);

    if (dto.name && dto.name !== service.name) {
      await this.assertNameUnique(tenantId, dto.name, id);
      service.name = dto.name;
    }
    if (dto.categoryId !== undefined) {
      if (dto.categoryId) {
        await this.assertCategoryUsable(tenantId, dto.categoryId);
        service.category = { id: dto.categoryId } as ServiceCategory;
      } else {
        service.category = undefined;
      }
    }
    if (dto.description !== undefined) service.description = dto.description;
    if (dto.durationMinutes !== undefined)
      service.duration_minutes = dto.durationMinutes;
    if (dto.pricingType !== undefined) service.pricing_type = dto.pricingType;
    if (dto.basePrice !== undefined) service.base_price = dto.basePrice;
    if (dto.taxTreatment !== undefined)
      service.tax_treatment = dto.taxTreatment;
    if (dto.isActive !== undefined) service.is_active = dto.isActive;
    if (
      dto.recallEnabled !== undefined ||
      dto.recallIntervalDays !== undefined
    ) {
      Object.assign(service, this.recallColumns(dto, service));
    }
    this.applyPromotion(
      service,
      dto,
      await this.isBranchPriced(tenantId, id, dto.branchIds),
    );

    await this.saveWithBranches(tenantId, service, dto.branchIds);
    this.announceChange(tenantId, id);
    return this.getDetails(tenantId, id);
  }

  /**
   * Soft-deletes a service, but ONLY when it is safe to retire:
   *  - no upcoming (future, non-terminal) appointments reference it, and
   *  - no staff member is still assigned to it.
   * Otherwise rejects with 409 and steers the caller to deactivate instead — the
   * normal lifecycle operation. Mirrors the category "owns services" guard.
   */
  async remove(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    await this.findOneOrThrow(tenantId, id);

    const upcoming = await this.appointmentServices.count({
      where: {
        tenant: { id: tenantId },
        service: { id },
        appointment: {
          start_at: MoreThanOrEqual(new Date()),
          status: Not(In(TERMINAL_APPOINTMENT_STATUSES)),
        },
      },
    });
    if (upcoming > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a service with upcoming appointments. Deactivate it instead so it stays bookable history.',
        publicContext: { upcomingAppointments: upcoming },
      });
    }

    const assigned = await this.staffServices.count({
      where: { tenant: { id: tenantId }, service: { id } },
    });
    if (assigned > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a service that is still assigned to staff. Unassign it from all staff (or deactivate it) first.',
        publicContext: { staffAssignments: assigned },
      });
    }

    await this.services.softDelete(id);
    this.announceChange(tenantId, id);
    return { id, deleted: true };
  }

  async setActive(
    tenantId: string,
    id: string,
    active: boolean,
  ): Promise<Service> {
    const service = await this.findOneOrThrow(tenantId, id);
    service.is_active = active;
    await this.services.save(service);
    this.announceChange(tenantId, id);
    return this.findOneOrThrow(tenantId, id);
  }

  async list(tenantId: string, query: QueryServicesDto) {
    const where: FindOptionsWhere<Service> = { tenant: { id: tenantId } };
    if (query.isActive !== undefined) where.is_active = query.isActive;
    if (query.categoryId) {
      // Filtering by a main category includes the services of its subcategories.
      where.category = {
        id: In(
          await this.categoriesSvc.idsWithSubcategories(
            tenantId,
            query.categoryId,
          ),
        ),
      };
    }
    if (query.search) where.name = ILike(`%${query.search}%`);

    const duration = this.range(query.minDuration, query.maxDuration);
    if (duration) where.duration_minutes = duration;

    const price = this.range(query.minPrice, query.maxPrice);
    if (price) where.base_price = price;

    const [data, total] = await this.services.findAndCount({
      where,
      relations: { category: { parent: true } },
      // `id` is the unique tiebreaker so rows tying on the sort column (name, duration…)
      // are never repeated or skipped between pages.
      order: { [query.sortBy]: query.sortOrder, id: 'ASC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    const at = new Date();
    return {
      data: await this.withBranches(
        tenantId,
        data.map((r) => withPricing(r, at)),
      ),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /**
   * Compact, active-only projection for service selectors (Appointments, Staff
   * assignment, and any future booking UI). Not paginated; capped via `limit`.
   */
  async lookup(
    tenantId: string,
    dto: LookupServicesDto,
  ): Promise<ServiceLookupItem[]> {
    const where: FindOptionsWhere<Service> = {
      tenant: { id: tenantId },
      is_active: true,
    };
    if (dto.search) where.name = ILike(`%${dto.search}%`);

    const rows = await this.services.find({
      where,
      select: LOOKUP_SELECT,
      order: { name: 'ASC' },
      take: dto.limit,
    });
    const at = new Date();
    return rows.map((r) => withPricing(r, at));
  }

  /**
   * Booking-availability selector: active services, optionally narrowed to those
   * a given staff member can perform (`staff_services`) and/or a category. The
   * preferred selector for Appointment / AI / WhatsApp booking flows.
   */
  async available(
    tenantId: string,
    dto: AvailableServicesDto,
  ): Promise<BookableServiceItem[]> {
    let staffServiceIds: string[] | null = null;
    if (dto.staffId) {
      const assigned = await this.staffServices.find({
        where: { tenant: { id: tenantId }, staff: { id: dto.staffId } },
        relations: { service: true },
      });
      staffServiceIds = assigned.map((a) => a.service.id);
      if (staffServiceIds.length === 0) return [];
    }

    // A category the clinic has NOT selected in Services → Categories
    // (`is_active = false`), or a subcategory under an unselected main, takes
    // its services out of booking. Uncategorised services stay bookable. Done
    // in SQL (not by the client after pagination) so `limit` counts only rows
    // that can actually be offered.
    const qb = this.services
      .createQueryBuilder('s')
      .leftJoin('s.category', 'c')
      .leftJoin('c.parent', 'p')
      .select([
        's.id',
        's.name',
        's.duration_minutes',
        's.pricing_type',
        's.base_price',
        's.promo_price',
        's.promo_starts_at',
        's.promo_ends_at',
        'c.id',
        'c.name',
        'c.parent_id',
        'p.id',
        'p.name',
      ])
      .where('s."tenantId" = :tenantId', { tenantId })
      .andWhere('s.is_active = true')
      // Shared with the staff-services endpoints (see offerable-service.filter).
      .andWhere(categorySelectedSql());

    if (dto.categoryId) {
      // A main category matches its own services and those of its
      // subcategories; a subcategory matches only itself.
      qb.andWhere('(c.id = :categoryId OR c.parent_id = :categoryId)', {
        categoryId: dto.categoryId,
      });
    }
    if (dto.search?.trim()) {
      qb.andWhere('s.name ILIKE :search', {
        search: containsPattern(dto.search.trim()),
      });
    }
    if (staffServiceIds) {
      qb.andWhere('s.id IN (:...staffServiceIds)', { staffServiceIds });
    }
    // Branch-aware (audit S-04): only what the branch offers, at its price —
    // the branch catalogue rule the booking write applies.
    if (dto.branchId) {
      qb.andWhere(offeredAtBranchSql(':branchId'), { branchId: dto.branchId });
    }

    const rows = await qb
      .orderBy('s.name', 'ASC')
      .addOrderBy('s.id', 'ASC')
      // Only many-to-one joins, so rows never multiply: a plain LIMIT is exact
      // (`take` would add a second DISTINCT-id query for nothing).
      .limit(dto.limit)
      .getMany();
    const at = new Date();
    if (!dto.branchId || rows.length === 0)
      return rows.map((r) => withPricing(r, at)) as BookableServiceItem[];
    const ids = rows.map((r) => r.id);
    const offers = resolveBranchOffers(
      await loadBranchPriceRows(this.dataSource, tenantId, ids),
      ids,
      dto.branchId,
    );
    return rows.map((r) =>
      withPricing(r, at, offers.get(r.id)?.branchPrice),
    ) as BookableServiceItem[];
  }

  /** Aggregate counts for dashboards — total / active / inactive / categories. */
  async stats(tenantId: string): Promise<ServiceStats> {
    const [total, active, categories] = await Promise.all([
      this.services.count({ where: { tenant: { id: tenantId } } }),
      this.services.count({
        where: { tenant: { id: tenantId }, is_active: true },
      }),
      this.categoriesSvc.count(tenantId),
    ]);
    return { total, active, inactive: total - active, categories };
  }

  /** Detail view including the owning category and the linked branches. */
  async getDetails(
    tenantId: string,
    id: string,
  ): Promise<Service & ServicePricing & ServiceBranches> {
    const service = withPricing(await this.findOneOrThrow(tenantId, id));
    return (await this.withBranches(tenantId, [service]))[0];
  }

  private async withBranches<T extends { id: string }>(
    tenantId: string,
    services: T[],
  ): Promise<(T & ServiceBranches)[]> {
    if (services.length === 0) return [];
    const links = await loadBranchPriceRows(
      this.dataSource,
      tenantId,
      services.map((s) => s.id),
    );
    return services.map((s) => {
      const ids = links
        .filter((l) => l.serviceId === s.id)
        .map((l) => l.branchId);
      return Object.assign(s, { branch_ids: ids.length ? ids : null });
    });
  }

  /** Bare ownership/existence check (includes the owning category). */
  async findOneOrThrow(tenantId: string, id: string): Promise<Service> {
    const service = await this.services.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { category: { parent: true } },
    });
    if (!service) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Service not found' });
    }
    return service;
  }

  /**
   * Applies and validates the offer fields of a create/update onto `service`
   * (which already carries the request's `base_price`/`pricing_type`).
   *
   *  - `promoPrice: null` removes the offer (all three columns cleared);
   *  - otherwise the MERGED state must be all-or-nothing, `0 < promo < base`,
   *    `end > start`, and an offer being set or moved must end in the future;
   *  - a branch-priced or VARIABLE service cannot carry an offer (D3);
   *  - a `base_price` change is re-checked against a still-relevant offer.
   * `base_price` itself is never written here. Moving the window re-arms the
   * boundary sweep's claim marker. The DB check `CK_services_promotion_valid`
   * is the backstop behind every rule except "ends in the future".
   */
  /**
   * Spec 022 (T072) — the recall columns a create/update asks for, merged with what the service
   * already has. Recalls need an interval; clearing the interval switches them off.
   */
  private recallColumns(
    dto: { recallEnabled?: boolean; recallIntervalDays?: number | null },
    current: {
      recall_enabled: boolean;
      recall_interval_days?: number | null;
    } | null,
  ): { recall_enabled: boolean; recall_interval_days: number | null } {
    const interval =
      dto.recallIntervalDays !== undefined
        ? dto.recallIntervalDays
        : (current?.recall_interval_days ?? null);
    let enabled = dto.recallEnabled ?? current?.recall_enabled ?? false;
    if (interval === null) {
      if (dto.recallEnabled === true) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, {
          message:
            'A recall interval (7-730 days) is required to turn recalls on.',
        });
      }
      enabled = false;
    }
    return { recall_enabled: enabled, recall_interval_days: interval };
  }

  private applyPromotion(
    service: Service,
    dto: CreateServiceDto | UpdateServiceDto,
    branchPriced: boolean,
  ): void {
    function fail(reason: string, message: string, field: string): never {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message,
        publicContext: { reason, field },
      });
    }

    const touched =
      dto.promoPrice !== undefined ||
      dto.promoStartsAt !== undefined ||
      dto.promoEndsAt !== undefined;

    if (dto.promoPrice === null) {
      service.promo_price = null;
      service.promo_starts_at = null;
      service.promo_ends_at = null;
      service.promo_ended_processed_at = null;
      return;
    }

    if (touched) {
      if (dto.promoPrice !== undefined) service.promo_price = dto.promoPrice;
      if (dto.promoStartsAt !== undefined)
        service.promo_starts_at = dto.promoStartsAt
          ? parsePlatformInstant(dto.promoStartsAt)
          : null;
      if (dto.promoEndsAt !== undefined)
        service.promo_ends_at = dto.promoEndsAt
          ? parsePlatformInstant(dto.promoEndsAt)
          : null;
      service.promo_ended_processed_at = null;
    }

    const price =
      service.promo_price == null ? null : Number(service.promo_price);
    const start = service.promo_starts_at ?? null;
    const end = service.promo_ends_at ?? null;
    if (price == null && !start && !end) return;
    if (price == null || !start || !end) {
      fail(
        PROMOTION_REFUSAL.INCOMPLETE,
        'An offer needs a price, a start date and an end date',
        price == null ? 'promoPrice' : !start ? 'promoStartsAt' : 'promoEndsAt',
      );
    }

    // An EXPIRED offer no longer prices anything (sold visits keep their own
    // snapshot). If an untouched expired offer now conflicts with the request
    // (e.g. the original price was lowered below it), it is dropped rather than
    // blocking the edit or tripping the DB check.
    if (!touched && promotionState(service) === 'EXPIRED') {
      const stillValid =
        service.base_price != null &&
        service.pricing_type !== PricingType.VARIABLE &&
        toCents(price) < toCents(service.base_price);
      if (!stillValid) {
        service.promo_price = null;
        service.promo_starts_at = null;
        service.promo_ends_at = null;
        service.promo_ended_processed_at = null;
      }
      return;
    }

    if (service.pricing_type === PricingType.VARIABLE) {
      fail(
        PROMOTION_REFUSAL.VARIABLE,
        'A variable-priced service cannot have an offer',
        'promoPrice',
      );
    }
    if (branchPriced) {
      fail(
        PROMOTION_REFUSAL.BRANCH_PRICED,
        'This service is priced per branch, so it cannot have an offer yet',
        'promoPrice',
      );
    }
    if (!(price > 0)) {
      fail(
        PROMOTION_REFUSAL.NON_POSITIVE,
        'The offer price must be greater than zero',
        'promoPrice',
      );
    }
    if (service.base_price == null) {
      fail(
        PROMOTION_REFUSAL.NO_BASE_PRICE,
        'Set the original price before adding an offer',
        'basePrice',
      );
    }
    if (!(toCents(price) < toCents(service.base_price))) {
      fail(
        PROMOTION_REFUSAL.NOT_BELOW_BASE,
        'The offer price must be lower than the original price',
        touched ? 'promoPrice' : 'basePrice',
      );
    }
    if (!(end.getTime() > start.getTime())) {
      fail(
        PROMOTION_REFUSAL.BAD_WINDOW,
        'The offer must end after it starts',
        'promoEndsAt',
      );
    }
    if (touched && end.getTime() <= Date.now()) {
      fail(
        PROMOTION_REFUSAL.ENDED,
        'The offer end date is already in the past',
        'promoEndsAt',
      );
    }
  }

  /**
   * True when the service has active per-branch PRICES (D3: no offers on those)
   * at the branches it keeps. A link without a price does not count.
   */
  private async isBranchPriced(
    tenantId: string,
    serviceId: string,
    keptBranchIds?: string[] | null,
  ): Promise<boolean> {
    const rows = await loadBranchPriceRows(this.dataSource, tenantId, [
      serviceId,
    ]);
    return rows.some(
      (r) =>
        r.price != null &&
        (keptBranchIds === undefined || !!keptBranchIds?.includes(r.branchId)),
    );
  }

  /** Builds a Between / >= / <= operator from an optional min and max. */
  private range(min?: number, max?: number) {
    if (min !== undefined && max !== undefined) return Between(min, max);
    if (min !== undefined) return MoreThanOrEqual(min);
    if (max !== undefined) return LessThanOrEqual(max);
    return undefined;
  }

  private async assertNameUnique(
    tenantId: string,
    name: string,
    excludeId?: string,
  ): Promise<void> {
    const existing = await this.services.findOne({
      where: { tenant: { id: tenantId }, name },
    });
    if (existing && existing.id !== excludeId) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A service with this name already exists',
      });
    }
  }

  /**
   * Catalog mode (`mainCategoryId` sent): the service IS a subcategory of the
   * clinic's catalog. The server resolves the subcategory itself, requires it
   * (and its parent) to be active, requires its stored parent to equal
   * `mainCategoryId`, and overrides `name` with the subcategory's name — the
   * client's relationship claim and name are never trusted. Without
   * `mainCategoryId` the DTO passes through untouched (legacy callers).
   */
  private async applyCatalogSelection<
    T extends { name?: string; categoryId?: string; mainCategoryId?: string },
  >(tenantId: string, dto: T): Promise<T> {
    if (!dto.mainCategoryId) return dto;
    if (!dto.categoryId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'A subcategory is required when a main category is given',
      });
    }
    const sub = await this.categoriesSvc.findOneOrThrow(
      tenantId,
      dto.categoryId,
    );
    if (!sub.parent_id || !sub.parent) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'The selected category is not a subcategory',
      });
    }
    if (sub.parent_id !== dto.mainCategoryId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'The subcategory does not belong to the selected main category',
      });
    }
    if (!sub.is_active || !sub.parent.is_active) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'The selected service category is inactive',
      });
    }
    return { ...dto, name: sub.name };
  }

  /** The category must exist in this tenant AND be active. */
  private async assertCategoryUsable(
    tenantId: string,
    categoryId: string,
  ): Promise<void> {
    const category = await this.categoriesSvc.findOneOrThrow(
      tenantId,
      categoryId,
    );
    if (!category.is_active) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'The selected service category is inactive',
      });
    }
  }
}
