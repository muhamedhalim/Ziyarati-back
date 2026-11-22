import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

/** The ten system categories every clinic starts with (FR-011). Names come from i18n, never the database. */
export const SYSTEM_EXPENSE_CATEGORY_KEYS = [
  'rent',
  'salaries_wages',
  'utilities',
  'medical_supplies',
  'equipment_maintenance',
  'marketing',
  'software_subscriptions',
  'payment_processing_fees',
  'taxes_government_fees',
  'other',
] as const;
export type SystemExpenseCategoryKey =
  (typeof SYSTEM_EXPENSE_CATEGORY_KEYS)[number];

/** The category the payout-fee system expenses post to (FR-016): it can never be archived (FR-011). */
export const PAYMENT_PROCESSING_FEES_KEY: SystemExpenseCategoryKey =
  'payment_processing_fees';

/**
 * An expense category (spec 018, data-model §2.4). System categories keep an
 * i18n key and cannot be renamed; custom ones are `custom:{uuid}` with a name.
 * Never deleted — archived only.
 */
@Index('UQ_expense_categories_key', ['tenantId', 'key'], { unique: true })
@Entity('expense_categories')
export class ExpenseCategory {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_expense_categories_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'varchar', length: 48 })
  key!: string;

  /** Custom categories only. */
  @Column({ type: 'varchar', length: 120, nullable: true })
  name!: string | null;

  @Column({ type: 'boolean', name: 'is_system', default: false })
  isSystem!: boolean;

  @Column({ type: 'timestamptz', name: 'archived_at', nullable: true })
  archivedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
