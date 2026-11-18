import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  Index,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

import { ResourcePriceCatalog } from './ResourcePriceCatalog';
import { User } from '../Auth&RBAC/User';

/**
 * One admin-defined package of a fixed add-on type (2026-11-18 add-on
 * reorganisation): "1,000 appointments for 5,000 EGP", "100 GB for 500 EGP".
 *
 * The admin sets `quantity` and `total_price_minor` DIRECTLY — there is no unit
 * price and no relation between the two is enforced or derived; an add-on may
 * carry several packages at whatever prices the admin chooses.
 *
 * `quantity` is in the add-on's package unit (`ADDON_PACKAGE_UNIT` in
 * `sellable-resource.registry.ts`: tokens, appointments, branches, campaigns,
 * seats, gigabytes). Money is integer MINOR units (bigint, returned as string).
 *
 * Packages are never hard-deleted by the app: `archived_at` retires one, and a
 * purchase snapshots the package's quantity/price onto its own row, so editing
 * or archiving a package never changes an existing purchase. Created by
 * migration `1730184000000-ResourcePricePackages`.
 */
@Entity('resource_price_packages')
@Index('IX_resource_price_packages_item', ['item_key'])
@Index('UQ_resource_price_packages_live', ['item_key', 'quantity', 'currency'], {
  unique: true,
  where: '"archived_at" IS NULL',
})
export class ResourcePricePackage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => ResourcePriceCatalog, { nullable: false, onDelete: 'RESTRICT' })
  catalogItem!: ResourcePriceCatalog;

  /** Denormalised from the catalog row — code-owned add-on type, never admin-editable. */
  @Column({ length: 64 })
  item_key!: string;

  /** Package size in the add-on's package unit (> 0). */
  @Column({ type: 'bigint' })
  quantity!: string;

  /** The admin's total price for the whole package, in MINOR units (> 0). */
  @Column({ type: 'bigint' })
  total_price_minor!: string;

  @Column({ length: 3, default: 'SAR' })
  currency!: string;

  @Column({ default: true })
  is_active!: boolean;

  @Column({ default: 0 })
  sort_order!: number;

  @Column({ type: 'timestamptz', nullable: true })
  archived_at?: Date | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  updatedBy?: User;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}
