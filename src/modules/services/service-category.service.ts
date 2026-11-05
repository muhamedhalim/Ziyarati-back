import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, ILike, IsNull, Repository } from 'typeorm';

import { ServiceCategory } from '../../entities/Services/ServiceCategory';
import { Service } from '../../entities/Services/Service';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

import { CreateServiceCategoryDto } from './dto/create-service-category.dto';
import { UpdateServiceCategoryDto } from './dto/update-service-category.dto';
import { QueryServiceCategoriesDto } from './dto/query-service-categories.dto';

/** Escapes LIKE/ILIKE wildcards so a user's search text is matched literally. */
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

/**
 * Service categories — an optional grouping layer over the Service catalog.
 *
 * Two levels: a MAIN category (`parent_id` NULL) may own SUBCATEGORIES
 * (`parent_id` = a main category of the same clinic). Services may be attached
 * to either level. The tree is never deeper than two levels.
 *
 * Tenant isolation: every query filters `where: { tenant: { id: tenantId } }`
 * and the tenant always comes from TenantContext (never from input). Soft delete
 * via `deleted_at`; `name` is unique per (non-deleted) tenant AND PARENT — the
 * same subcategory name may sit under two different main categories. A category
 * cannot be deleted while it still owns services or subcategories — callers
 * must reassign or remove those first.
 */
@Injectable()
export class ServiceCategoryService {
  constructor(
    @InjectRepository(ServiceCategory)
    private readonly categories: Repository<ServiceCategory>,
    @InjectRepository(Service)
    private readonly services: Repository<Service>,
  ) {}

  async create(
    tenantId: string,
    dto: CreateServiceCategoryDto,
  ): Promise<ServiceCategory> {
    const parentId = dto.parentId ?? null;
    if (parentId) await this.assertParentUsable(tenantId, parentId);
    await this.assertNameUnique(tenantId, dto.name, parentId);
    const category = this.categories.create({
      tenant: { id: tenantId } as Tenant,
      name: dto.name,
      description: dto.description,
      is_active: dto.isActive ?? true,
      parent_id: parentId,
      sort_order: await this.nextSortOrder(tenantId, parentId),
    });
    return this.categories.save(category);
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateServiceCategoryDto,
  ): Promise<ServiceCategory> {
    const category = await this.findOneOrThrow(tenantId, id);

    const nextParentId =
      dto.parentId === undefined ? (category.parent_id ?? null) : dto.parentId;
    const parentChanged = nextParentId !== (category.parent_id ?? null);
    const nextName = dto.name && dto.name !== category.name ? dto.name : null;

    if (parentChanged && nextParentId) {
      await this.assertParentUsable(tenantId, nextParentId, id);
      // A category that already owns subcategories cannot itself become a sub.
      const children = await this.categories.count({
        where: { tenant: { id: tenantId }, parent_id: id },
      });
      if (children > 0) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'A category that has subcategories cannot be moved under another category',
          publicContext: { subcategories: children },
        });
      }
    }
    if (nextName || parentChanged) {
      await this.assertNameUnique(
        tenantId,
        nextName ?? category.name,
        nextParentId,
        id,
      );
    }

    if (nextName) category.name = nextName;
    if (parentChanged) {
      category.parent_id = nextParentId;
      category.parent = undefined;
      category.sort_order = await this.nextSortOrder(tenantId, nextParentId);
    }
    if (dto.description !== undefined) category.description = dto.description;
    if (dto.isActive !== undefined) category.is_active = dto.isActive;

    return this.categories.save(category);
  }

  async remove(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    await this.findOneOrThrow(tenantId, id);

    const subcategories = await this.categories.count({
      where: { tenant: { id: tenantId }, parent_id: id },
    });
    if (subcategories > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a category that still has subcategories. Delete or move its subcategories first.',
        publicContext: { subcategories },
      });
    }

    const owned = await this.services.count({
      where: { tenant: { id: tenantId }, category: { id } },
    });
    if (owned > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Cannot delete a category that still owns services. Reassign or remove its services first.',
        publicContext: { services: owned },
      });
    }

    await this.categories.softDelete(id);
    return { id, deleted: true };
  }

  async getDetails(tenantId: string, id: string): Promise<ServiceCategory> {
    return this.findOneOrThrow(tenantId, id);
  }

  /**
   * Flat list (default) or, with `query.tree`, a two-level tree.
   *
   * Flat: every matching category, newest first (the long-standing contract the
   * service form / filters rely on), optionally narrowed to one parent.
   *
   * Tree: pagination is over MAIN categories (`total` = main categories); each
   * main carries its `children`. Search matches a main by its own name or by any
   * of its subcategories; a main that matches by name keeps ALL its children, one
   * that matches only through a child keeps just the matching children.
   */
  async list(tenantId: string, query: QueryServiceCategoriesDto) {
    return query.tree
      ? this.listTree(tenantId, query)
      : this.listFlat(tenantId, query);
  }

  private async listFlat(tenantId: string, query: QueryServiceCategoriesDto) {
    const where: FindOptionsWhere<ServiceCategory> = {
      tenant: { id: tenantId },
    };
    if (query.isActive !== undefined) where.is_active = query.isActive;
    if (query.search) {
      // Literal (escaped) substring match, same as before for plain text.
      where.name = ILike(`%${escapeLike(query.search)}%`);
    }
    if (query.parentId) where.parent_id = query.parentId;

    const [data, total] = await this.categories.findAndCount({
      where,
      relations: { parent: true },
      order: { created_at: 'DESC', sort_order: 'ASC', id: 'ASC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    return { data, total, page: query.page, limit: query.limit };
  }

  private async listTree(tenantId: string, query: QueryServiceCategoriesDto) {
    const like = query.search?.trim()
      ? `%${escapeLike(query.search.trim())}%`
      : null;

    const mains = this.categories
      .createQueryBuilder('c')
      .where('c."tenantId" = :tenantId', { tenantId })
      .andWhere('c.parent_id IS NULL');
    if (query.isActive !== undefined) {
      mains.andWhere('c.is_active = :isActive', { isActive: query.isActive });
    }
    if (like) {
      mains.andWhere(
        `(c.name ILIKE :like ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM service_categories ch
             WHERE ch."parentId" = c.id
               AND ch."tenantId" = :tenantId
               AND ch.deleted_at IS NULL
               ${query.isActive !== undefined ? 'AND ch.is_active = :isActive' : ''}
               AND ch.name ILIKE :like ESCAPE '\\'
          ))`,
        { like },
      );
    }
    const [mainRows, total] = await mains
      .orderBy('c.sort_order', 'ASC')
      .addOrderBy('c.name', 'ASC')
      .addOrderBy('c.id', 'ASC')
      .skip((query.page - 1) * query.limit)
      .take(query.limit)
      .getManyAndCount();

    const childrenByParent = new Map<string, ServiceCategory[]>();
    if (mainRows.length > 0) {
      const children = this.categories
        .createQueryBuilder('ch')
        .innerJoin('ch.parent', 'p')
        .where('ch."tenantId" = :tenantId', { tenantId })
        .andWhere('ch.parent_id IN (:...ids)', {
          ids: mainRows.map((m) => m.id),
        });
      if (query.isActive !== undefined) {
        children.andWhere('ch.is_active = :isActive', {
          isActive: query.isActive,
        });
      }
      if (like) {
        children.andWhere(
          `(p.name ILIKE :like ESCAPE '\\' OR ch.name ILIKE :like ESCAPE '\\')`,
          { like },
        );
      }
      const rows = await children
        .orderBy('ch.sort_order', 'ASC')
        .addOrderBy('ch.name', 'ASC')
        .addOrderBy('ch.id', 'ASC')
        .getMany();
      for (const r of rows) {
        const list = childrenByParent.get(r.parent_id as string) ?? [];
        list.push(r);
        childrenByParent.set(r.parent_id as string, list);
      }
    }

    const data = mainRows.map((m) => ({
      ...m,
      children: childrenByParent.get(m.id) ?? [],
    }));
    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * The category itself plus its (non-deleted) subcategories — what "filter by
   * this category" means for a main category. An unknown id yields just itself
   * (the caller's filter then matches nothing, as before).
   */
  async idsWithSubcategories(tenantId: string, id: string): Promise<string[]> {
    const subs = await this.categories.find({
      where: { tenant: { id: tenantId }, parent_id: id },
      select: { id: true },
    });
    return [id, ...subs.map((c) => c.id)];
  }

  /** Count of (non-deleted) MAIN categories for a tenant — used by service stats. */
  async count(tenantId: string): Promise<number> {
    return this.categories.count({
      where: { tenant: { id: tenantId }, parent_id: IsNull() },
    });
  }

  /** Bare ownership/existence check — reused by the Service service for validation. */
  async findOneOrThrow(tenantId: string, id: string): Promise<ServiceCategory> {
    const category = await this.categories.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { parent: true },
    });
    if (!category) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Service category not found',
      });
    }
    return category;
  }

  /** The parent must be a live MAIN category of the same clinic (two levels max). */
  private async assertParentUsable(
    tenantId: string,
    parentId: string,
    selfId?: string,
  ): Promise<void> {
    if (selfId && parentId === selfId) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'A category cannot be its own parent',
      });
    }
    const parent = await this.categories.findOne({
      where: { id: parentId, tenant: { id: tenantId } },
    });
    if (!parent) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Parent service category not found',
      });
    }
    if (parent.parent_id) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message:
          'A subcategory cannot be used as a parent — categories are two levels deep',
      });
    }
  }

  /** Next display position among the siblings of `parentId` (1-based append). */
  private async nextSortOrder(
    tenantId: string,
    parentId: string | null,
  ): Promise<number> {
    const row = await this.categories
      .createQueryBuilder('c')
      .select('COALESCE(MAX(c.sort_order), 0)', 'max')
      .where('c."tenantId" = :tenantId', { tenantId })
      .andWhere(parentId ? 'c.parent_id = :parentId' : 'c.parent_id IS NULL', {
        parentId,
      })
      .getRawOne<{ max: string | number }>();
    return Number(row?.max ?? 0) + 1;
  }

  /** Name is unique among the siblings of one parent (or among main categories). */
  private async assertNameUnique(
    tenantId: string,
    name: string,
    parentId: string | null,
    excludeId?: string,
  ): Promise<void> {
    const existing = await this.categories.findOne({
      where: {
        tenant: { id: tenantId },
        name,
        parent_id: parentId ?? IsNull(),
      },
    });
    if (existing && existing.id !== excludeId) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A service category with this name already exists',
      });
    }
  }
}
