import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, ILike, In, IsNull, Repository } from 'typeorm';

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
    const parent = parentId
      ? await this.assertParentUsable(tenantId, parentId)
      : null;
    await this.assertNameUnique(tenantId, dto.name, parentId);
    const category = this.categories.create({
      tenant: { id: tenantId } as Tenant,
      name: dto.name,
      description: dto.description,
      is_active: dto.isActive ?? true,
      parent_id: parentId,
      sort_order: await this.nextSortOrder(tenantId, parentId),
    });
    const saved = await this.categories.save(category);
    await this.keepParentSelected(parent, saved.is_active);
    return saved;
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

    let nextParent: ServiceCategory | null = null;
    if (parentChanged && nextParentId) {
      nextParent = await this.assertParentUsable(tenantId, nextParentId, id);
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

    const saved = await this.categories.save(category);
    // An active sub under an unselected main would be unreachable (tree, service
    // form, Marketplace): selecting/moving a sub in keeps its main selected.
    if (saved.parent_id && saved.is_active) {
      await this.keepParentSelected(
        nextParent ??
          category.parent ??
          (await this.categories.findOne({
            where: { id: saved.parent_id, tenant: { id: tenantId } },
          })),
        true,
      );
    }
    return saved;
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

  /**
   * Select / deselect categories in bulk (the clinic owner's pick from the
   * specialty directory). "Selected" == `is_active`.
   *
   *  - select a SUB  -> its main is selected too (a sub under an unselected main
   *    would be unreachable in the tree, the service form and the Marketplace);
   *  - deselect a MAIN -> its subcategories are deselected too;
   *  - deselecting anything that still owns services is refused (409) — a
   *    service must never be left on a category the clinic can no longer offer.
   *
   * All-or-nothing in one transaction. Every id must belong to THIS clinic and
   * be live, otherwise 404 and nothing changes (no existence oracle for other
   * clinics' ids). Idempotent: rows already in the target state are not touched.
   */
  async setSelection(
    tenantId: string,
    ids: string[],
    selected: boolean,
  ): Promise<{ selected: boolean; changed: number; affectedIds: string[] }> {
    const unique = [...new Set(ids)];
    return this.categories.manager.transaction(async (manager) => {
      const repo = manager.getRepository(ServiceCategory);
      const requested = await repo.find({
        where: { id: In(unique), tenant: { id: tenantId } },
      });
      if (requested.length !== unique.length) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Service category not found',
        });
      }

      const affected = new Map<string, ServiceCategory>(
        requested.map((c) => [c.id, c]),
      );
      if (selected) {
        const parentIds = requested
          .map((c) => c.parent_id)
          .filter((p): p is string => !!p && !affected.has(p));
        if (parentIds.length > 0) {
          for (const p of await repo.find({
            where: {
              id: In([...new Set(parentIds)]),
              tenant: { id: tenantId },
            },
          })) {
            affected.set(p.id, p);
          }
        }
      } else {
        const mainIds = requested.filter((c) => !c.parent_id).map((c) => c.id);
        if (mainIds.length > 0) {
          for (const s of await repo.find({
            where: { parent_id: In(mainIds), tenant: { id: tenantId } },
          })) {
            affected.set(s.id, s);
          }
        }
      }

      const toChange = [...affected.values()].filter(
        (c) => c.is_active !== selected,
      );
      const changeIds = toChange.map((c) => c.id);

      if (!selected && changeIds.length > 0) {
        const owned = await manager.getRepository(Service).count({
          where: { tenant: { id: tenantId }, category: { id: In(changeIds) } },
        });
        if (owned > 0) {
          throw new AppError(ErrorCode.CONFLICT, {
            message:
              'Cannot deselect a category that still owns services. Reassign or remove its services first.',
            publicContext: { services: owned },
          });
        }
      }

      if (changeIds.length > 0) {
        await repo
          .createQueryBuilder()
          .update(ServiceCategory)
          .set({ is_active: selected })
          .where('"tenantId" = :tenantId', { tenantId })
          .andWhere('id IN (:...changeIds)', { changeIds })
          .andWhere('deleted_at IS NULL')
          .execute();
      }
      return {
        selected,
        changed: changeIds.length,
        affectedIds: [...affected.keys()],
      };
    });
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

  /**
   * Count of the clinic's SELECTED (active, non-deleted) MAIN categories — used
   * by service stats. Unselected directory entries are a menu, not the clinic's
   * categories, so they are not counted.
   */
  async count(tenantId: string): Promise<number> {
    return this.categories.count({
      where: {
        tenant: { id: tenantId },
        parent_id: IsNull(),
        is_active: true,
      },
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

  /** Selects `parent` when an active child is attached to an unselected one. */
  private async keepParentSelected(
    parent: ServiceCategory | null | undefined,
    childActive: boolean,
  ): Promise<void> {
    if (parent && childActive && !parent.is_active) {
      await this.categories.update({ id: parent.id }, { is_active: true });
      parent.is_active = true;
    }
  }

  /** The parent must be a live MAIN category of the same clinic (two levels max). */
  private async assertParentUsable(
    tenantId: string,
    parentId: string,
    selfId?: string,
  ): Promise<ServiceCategory> {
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
    return parent;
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
