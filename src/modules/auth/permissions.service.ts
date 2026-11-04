import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, FindOptionsWhere, Not, In, Repository } from 'typeorm';

import { Permission } from '../../entities/Auth&RBAC/Permission';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { User } from '../../entities/Auth&RBAC/User';
import { CreatePermissionDto } from './dto/create-permission.dto';
import { UpdatePermissionDto } from './dto/update-permission.dto';
import { AppError, ErrorCode } from '../../common/errors';
import {
  ALL_PERMISSION_SLUGS,
  RESERVED_PERMISSION_SLUGS,
} from '../../rbac/rbac.constants';

/** Who is reading the catalogue — decides whether platform-reserved slugs show. */
export interface CatalogueViewer {
  /**
   * `true` only for a platform super-admin. Everyone else (a clinic Owner
   * holding `roles.manage`) must not be able to enumerate the slugs/ids of
   * permissions they can never be granted — see RESERVED_PERMISSION_SLUGS.
   */
  includeReserved: boolean;
}

const TENANT_VIEWER: CatalogueViewer = { includeReserved: false };

/**
 * Permissions form a global catalogue (no tenant column): the set of actions
 * the platform recognises. Tenants consume them by attaching them to roles.
 * Mutating the catalogue is a super-admin operation (enforced at the controller).
 */
@Injectable()
export class PermissionsService {
  constructor(
    @InjectRepository(Permission)
    private readonly permissions: Repository<Permission>,
    @InjectRepository(AuditLog)
    private readonly auditLogs: Repository<AuditLog>,
  ) {}

  async create(
    dto: CreatePermissionDto,
    actorId?: string,
  ): Promise<Permission> {
    const exists = await this.permissions.findOne({
      where: { slug: dto.slug },
    });
    if (exists) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A permission with this slug already exists',
      });
    }
    return this.permissions.manager.transaction(async (m) => {
      const repo = m.getRepository(Permission);
      const saved = await repo.save(repo.create(dto));
      await this.audit(
        m,
        actorId,
        'rbac.permission.created',
        saved,
        undefined,
        {
          module: saved.module ?? null,
        },
      );
      return saved;
    });
  }

  findAll(
    module?: string,
    viewer: CatalogueViewer = TENANT_VIEWER,
  ): Promise<Permission[]> {
    const where: FindOptionsWhere<Permission> = module ? { module } : {};
    if (!viewer.includeReserved) {
      where.slug = Not(In([...RESERVED_PERMISSION_SLUGS]));
    }
    return this.permissions.find({
      where,
      order: { module: 'ASC', name: 'ASC' },
    });
  }

  async findOne(
    id: string,
    viewer: CatalogueViewer = { includeReserved: true },
  ): Promise<Permission> {
    const permission = await this.permissions.findOne({ where: { id } });
    // A reserved permission is reported as "not found" to a non-platform
    // viewer — indistinguishable from a random id, so it cannot be probed.
    if (
      !permission ||
      (!viewer.includeReserved &&
        RESERVED_PERMISSION_SLUGS.has(
          permission.slug as Parameters<
            typeof RESERVED_PERMISSION_SLUGS.has
          >[0],
        ))
    ) {
      throw new AppError(ErrorCode.PERMISSION_NOT_FOUND);
    }
    return permission;
  }

  async update(
    id: string,
    dto: UpdatePermissionDto,
    actorId?: string,
  ): Promise<Permission> {
    const permission = await this.findOne(id);
    const before = { name: permission.name, module: permission.module ?? null };
    Object.assign(permission, dto);
    return this.permissions.manager.transaction(async (m) => {
      const saved = await m.getRepository(Permission).save(permission);
      await this.audit(m, actorId, 'rbac.permission.updated', saved, before, {
        name: saved.name,
        module: saved.module ?? null,
      });
      return saved;
    });
  }

  async remove(id: string, actorId?: string): Promise<void> {
    const permission = await this.findOne(id);
    // A slug that is still part of the code-level RBAC contract is referenced
    // by live `@RequirePermissions` guards and by the seeder. Deleting its row
    // would cascade away every role grant (tenant custom roles never get them
    // back) and the guards would deny everyone until a reseed. Retire it from
    // the registry in code first, then delete the stray row.
    if ((ALL_PERMISSION_SLUGS as string[]).includes(permission.slug)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This permission is part of the RBAC registry and cannot be deleted. Remove it from rbac.constants.ts first.',
      });
    }
    // TypeORM clears the primary key on the removed instance — keep a copy.
    const removed = { id: permission.id, slug: permission.slug };
    await this.permissions.manager.transaction(async (m) => {
      await m.getRepository(Permission).remove(permission);
      await this.audit(m, actorId, 'rbac.permission.deleted', removed);
    });
  }

  /** Atomic audit row for a catalogue mutation (slug is a code identifier, not PII). */
  private async audit(
    m: EntityManager,
    actorId: string | undefined,
    action: string,
    permission: Pick<Permission, 'id' | 'slug'>,
    oldValues?: Record<string, unknown>,
    newValues?: Record<string, unknown>,
  ): Promise<void> {
    const repo = m.getRepository(AuditLog);
    await repo.save(
      repo.create({
        user: actorId ? ({ id: actorId } as User) : undefined,
        action,
        entity_type: 'permission',
        entity_id: permission.id,
        entity_label: permission.slug,
        old_values: oldValues,
        new_values: { ...newValues, result: 'applied' },
      }),
    );
  }
}
