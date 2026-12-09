import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Not, Repository, IsNull } from 'typeorm';

import { Branch } from '../../entities/SaaS-Core/Branch';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentStatus } from '../../entities/enums';
import { CreateBranchDto } from './dto/create-branch.dto';
import { UpdateBranchDto } from './dto/update-branch.dto';
import { AppError, ErrorCode } from '../../common/errors';
import { isValidPostalCode } from '../../common/validators/postal-code';
import { UsageService } from '../subscription-billing/usage.service';
import { COUNT_LIMIT } from '../subscription-billing/usage-metric';
import { PERMISSION } from '../../rbac/rbac.constants';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { BranchCity, BranchCityService } from './branch-city.service';
import { countResource } from '../subscription-billing/resource-counts';
import { DEFAULT_TENANT_TIMEZONE } from './tenant-locale.defaults';

/** A branch plus its resolved city (`null` when none is recorded). */
export type BranchWithCity = Branch & { city: BranchCity | null };

/** Caller identity for the branches.update_own ownership check (FND-017). */
export interface BranchCaller {
  id: string;
  permissions: string[];
}

/**
 * Branches are a child aggregate of Tenant. EVERY method is scoped to a
 * `tenantId` (supplied by the controller from the authenticated principal), so
 * one clinic can never read or mutate another clinic's branches.
 */
@Injectable()
export class BranchService {
  constructor(
    @InjectRepository(Branch) private readonly branches: Repository<Branch>,
    @InjectRepository(BranchUser)
    private readonly branchUsers: Repository<BranchUser>,
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    private readonly usage: UsageService,
    private readonly branchScope: BranchScopeService,
    private readonly cities: BranchCityService,
  ) {}

  async create(
    tenantId: string,
    dto: CreateBranchDto,
  ): Promise<BranchWithCity> {
    const tenant = await this.tenants.findOne({
      where: { id: tenantId },
      select: { id: true, default_timezone: true, country_id: true },
    });
    const cityId = await this.resolveCityId(dto, tenant?.country_id);

    const branch = this.branches.create({
      tenant: { id: tenantId } as Tenant,
      name: dto.name,
      address: dto.address,
      city_id: cityId,
      latitude: dto.latitude ?? null,
      longitude: dto.longitude ?? null,
      district: dto.district ?? null,
      postal_code: dto.postalCode ?? null,
      country_code: dto.countryCode ?? null,
      phone: dto.phone,
      whatsapp_phone: dto.whatsappPhone,
      // Every branch runs on Saudi time. The DTO only accepts Asia/Riyadh, and a
      // clinic row still carrying a legacy zone is NOT inherited — that is how
      // a new branch used to come out as 'UTC'.
      timezone: DEFAULT_TENANT_TIMEZONE,
      is_active: true,
    });
    // Plan limit: max_branches. The tenant's existing (non-deleted) branches are
    // counted UNDER a per-tenant lock and the insert is in the same transaction
    // (BAO-06), so concurrent creates cannot overshoot the cap; 422 when it would
    // be exceeded. No cap applies under free mode / trial / active override.
    const saved = await this.usage.withCountCap(
      tenantId,
      [{ column: COUNT_LIMIT.BRANCHES }],
      // The one counting rule (resource-counts.ts) the usage dashboards read too.
      (manager) => countResource(manager, tenantId, 'branches'),
      (manager) => manager.getRepository(Branch).save(branch),
    );
    return this.withCity(saved);
  }

  async findAll(tenantId: string): Promise<BranchWithCity[]> {
    const rows = await this.branches.find({
      where: { tenant: { id: tenantId } },
      order: { created_at: 'ASC' },
    });
    const byId = await this.cities.loadByIds(rows.map((b) => b.city_id ?? ''));
    return rows.map((b) => ({
      ...b,
      city: (b.city_id && byId.get(b.city_id)) || null,
    }));
  }

  async findOne(tenantId: string, id: string): Promise<BranchWithCity> {
    return this.withCity(await this.findEntity(tenantId, id));
  }

  /** Tenant-scoped entity lookup — the one place a branch is fetched by id. */
  private async findEntity(tenantId: string, id: string): Promise<Branch> {
    const branch = await this.branches.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!branch) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
    }
    return branch;
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateBranchDto,
    caller?: BranchCaller,
  ): Promise<BranchWithCity> {
    const branch = await this.findEntity(tenantId, id);
    // FND-017 — a caller holding only branches.update_own (not the
    // tenant-wide branches.update) may update ONLY a branch they're
    // assigned to. Mirrors the APPOINTMENTS_READ_OWN pattern: the guard
    // only checks flat possession of either slug, so the actual ownership
    // narrowing happens here in the service.
    if (caller && !caller.permissions.includes(PERMISSION.BRANCHES_UPDATE)) {
      await this.assertOwnBranch(tenantId, id, caller.id);
    }
    // Only touch the city when the caller actually sent one, so a partial
    // update (e.g. the active toggle) never re-resolves or clears it.
    let cityId = branch.city_id;
    if (dto.city !== undefined || dto.cityId !== undefined) {
      const tenant = await this.tenants.findOne({
        where: { id: tenantId },
        select: { id: true, country_id: true },
      });
      cityId = await this.resolveCityId(dto, tenant?.country_id);
    }
    // A saved point is a pair. The DTO rejects a lone value or a half-null
    // pair, but `undefined` ("keep") is invisible to it, so a request that
    // changes one half and leaves the other alone is refused here rather than
    // hitting the database CHECK as a 500.
    if ((dto.latitude === undefined) !== (dto.longitude === undefined)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'latitude and longitude must be provided together',
      });
    }
    // The DTO checks a postal code against the country in the SAME request; a
    // request that sends only one of the two is re-checked here against the pair
    // that will actually be saved.
    const nextPostal =
      dto.postalCode === undefined ? branch.postal_code : dto.postalCode;
    const nextCountry =
      dto.countryCode === undefined ? branch.country_code : dto.countryCode;
    if (
      (dto.postalCode !== undefined || dto.countryCode !== undefined) &&
      nextPostal != null &&
      !isValidPostalCode(nextPostal, nextCountry)
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'postalCode is not valid for the branch country',
      });
    }
    // Absent keeps the saved value; an explicit null clears it.
    const keepOr = <T>(sent: T | undefined, saved: T): T =>
      sent === undefined ? saved : sent;
    Object.assign(branch, {
      name: dto.name ?? branch.name,
      address: dto.address ?? branch.address,
      latitude: keepOr(dto.latitude, branch.latitude),
      longitude: keepOr(dto.longitude, branch.longitude),
      district: keepOr(dto.district, branch.district),
      postal_code: keepOr(dto.postalCode, branch.postal_code),
      country_code: keepOr(dto.countryCode, branch.country_code),
      city_id: cityId,
      phone: dto.phone ?? branch.phone,
      whatsapp_phone: dto.whatsappPhone ?? branch.whatsapp_phone,
      timezone: dto.timezone ?? branch.timezone,
      is_active: dto.isActive ?? branch.is_active,
    });
    return this.withCity(await this.branches.save(branch));
  }

  /**
   * Turns the request's city input into a `cities.id`. `city` (free text) is
   * find-or-created; `cityId` must reference an existing row. Sending both is
   * ambiguous, so it is rejected rather than silently preferring one.
   */
  private async resolveCityId(
    dto: { city?: string; cityId?: string },
    countryId?: number | null,
  ): Promise<string | undefined> {
    if (dto.city !== undefined && dto.cityId !== undefined) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Send either "city" or "cityId", not both',
      });
    }
    if (dto.city !== undefined) {
      return this.cities.resolveByName(dto.city, countryId);
    }
    if (dto.cityId !== undefined) {
      if (!(await this.cities.exists(dto.cityId))) {
        throw new AppError(ErrorCode.BAD_REQUEST, {
          message: 'Unknown cityId',
        });
      }
      return dto.cityId;
    }
    return undefined;
  }

  private async withCity(branch: Branch): Promise<BranchWithCity> {
    const byId = await this.cities.loadByIds(
      branch.city_id ? [branch.city_id] : [],
    );
    return {
      ...branch,
      city: (branch.city_id && byId.get(branch.city_id)) || null,
    };
  }

  /**
   * Deletion is only safe when: (1) it isn't the clinic's last remaining
   * branch — the appointment flow assumes at least one always exists; (2) no
   * staff are currently assigned to it (via `branch_users`) — they must be
   * reassigned first; (3) it has no upcoming, non-cancelled appointments.
   * Historical (past) appointments never block deletion — the soft-delete
   * preserves the branch row for their audit trail.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    const branch = await this.findEntity(tenantId, id);

    const totalBranches = await this.branches.count({
      where: { tenant: { id: tenantId } },
    });
    if (totalBranches <= 1) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete the only branch. A clinic must have at least one branch.',
      });
    }

    // Assignments of removed accounts stay behind and must not hold the branch.
    const assignedStaff = await this.branchUsers.count({
      where: {
        branch: { id },
        tenant: { id: tenantId },
        user: { deleted_at: IsNull() },
      },
    });
    if (assignedStaff > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a branch with staff assigned to it. Reassign staff to another branch first.',
      });
    }

    const upcomingAppointments = await this.appointments.count({
      where: {
        branch: { id },
        tenant: { id: tenantId },
        start_at: MoreThan(new Date()),
        status: Not(AppointmentStatus.CANCELLED),
      },
    });
    if (upcomingAppointments > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a branch with upcoming appointments. Cancel or reschedule them first.',
      });
    }

    await this.branches.softRemove(branch);
  }

  // ─────────────────────── FND-017: branch ABAC ──────────────────────── //

  /**
   * The membership lookup that used to live here (the `branch_users` query
   * plus its Redis cache) now lives in {@link BranchScopeService} — the one
   * place in the codebase that answers "which branches is this user assigned
   * to". Two other modules had grown their own uncached copies of it;
   * consolidating there removed both and gave them the cache for free.
   *
   * FND-017 semantics are unchanged: possession of the tenant-wide
   * `branches.update` is checked by `update` above, so only a caller holding
   * just `branches.update_own` ever reaches here.
   */
  private async assertOwnBranch(
    tenantId: string,
    branchId: string,
    userId: string,
  ): Promise<void> {
    const ownBranchIds = await this.branchScope.getMembershipBranchIds(
      tenantId,
      userId,
    );
    if (!ownBranchIds.includes(branchId)) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'You can only update a branch you are assigned to',
      });
    }
  }
}
