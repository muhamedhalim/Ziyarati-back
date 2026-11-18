import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';

import { ResourcePriceCatalog } from '../../entities/ResourcePricing/ResourcePriceCatalog';
import { ResourcePricePackage } from '../../entities/ResourcePricing/ResourcePricePackage';
import { AppError, ErrorCode } from '../../common/errors';
import {
  ADDON_PACKAGE_UNIT,
  OFFERED_ADDON_ITEM_KEYS,
  isOfferedAddon,
} from './sellable-resource.registry';

/** What an owner sees per add-on: the fixed type and the packages it can buy. */
export type ActiveCatalogItem = ResourcePriceCatalog & {
  packages: ResourcePricePackage[];
  package_unit: string;
};

/**
 * Read-only catalog access — what an owner may browse and buy. Scoped to the
 * six OFFERED add-on types (2026-11-18), to `is_active` rows, and to active,
 * non-archived packages. An inactive add-on or package must never be
 * purchasable, even by a direct id. Admin CRUD lives in
 * `ResourceCatalogAdminService`.
 */
@Injectable()
export class ResourceCatalogService {
  constructor(
    @InjectRepository(ResourcePriceCatalog)
    private readonly catalog: Repository<ResourcePriceCatalog>,
    @InjectRepository(ResourcePricePackage)
    private readonly packages: Repository<ResourcePricePackage>,
  ) {}

  /** Every active offered add-on that has at least one buyable package. */
  async listActive(): Promise<ActiveCatalogItem[]> {
    const items = await this.catalog.find({
      where: { is_active: true, item_key: In([...OFFERED_ADDON_ITEM_KEYS]) },
      order: { sort_order: 'ASC', item_key: 'ASC' },
    });
    if (items.length === 0) return [];
    const packages = await this.packages.find({
      where: {
        item_key: In(items.map((i) => i.item_key)),
        is_active: true,
        archived_at: IsNull(),
      },
      order: { sort_order: 'ASC', quantity: 'ASC' },
    });
    return items
      .map((item) => this.withPackages(item, packages))
      .filter((item) => item.packages.length > 0);
  }

  /** One active offered add-on by key (with its buyable packages), or 404. */
  async getActiveByKey(itemKey: string): Promise<ActiveCatalogItem> {
    const item = isOfferedAddon(itemKey)
      ? await this.catalog.findOne({ where: { item_key: itemKey, is_active: true } })
      : null;
    if (!item) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: `"${itemKey}" is not available for purchase`,
      });
    }
    const packages = await this.packages.find({
      where: { item_key: item.item_key, is_active: true, archived_at: IsNull() },
      order: { sort_order: 'ASC', quantity: 'ASC' },
    });
    return this.withPackages(item, packages);
  }

  /**
   * The purchase entry point: a buyable package AND its active, offered add-on,
   * or 404. Both are re-read here on every preview/create — the client sends
   * only the package id, never a quantity or a price.
   */
  async getBuyablePackage(
    packageId: string,
  ): Promise<{ item: ResourcePriceCatalog; pkg: ResourcePricePackage }> {
    const pkg = await this.packages.findOne({
      where: { id: packageId, is_active: true, archived_at: IsNull() },
    });
    const item =
      pkg && isOfferedAddon(pkg.item_key)
        ? await this.catalog.findOne({ where: { item_key: pkg.item_key, is_active: true } })
        : null;
    if (!pkg || !item) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'This add-on package is not available for purchase',
      });
    }
    return { item, pkg };
  }

  private withPackages(
    item: ResourcePriceCatalog,
    all: ResourcePricePackage[],
  ): ActiveCatalogItem {
    return Object.assign(item, {
      packages: all.filter((p) => p.item_key === item.item_key),
      package_unit: isOfferedAddon(item.item_key)
        ? ADDON_PACKAGE_UNIT[item.item_key].unit
        : item.unit_label,
    });
  }
}
