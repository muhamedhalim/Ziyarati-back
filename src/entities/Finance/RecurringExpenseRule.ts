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
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { ExpenseCategory } from './ExpenseCategory';
import type { ExpenseAllocationMode } from './Expense';

export const RECURRING_FREQUENCIES = ['MONTHLY', 'QUARTERLY', 'YEARLY'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];
export const RECURRING_STATUSES = ['ACTIVE', 'PAUSED', 'ENDED'] as const;
export type RecurringStatus = (typeof RECURRING_STATUSES)[number];

/** The template shared allocation of a rule: basis points or exact cents per branch (FR-012). */
export interface RecurringRuleAllocation {
  branchId: string;
  percent?: number;
  amount?: string;
}

/**
 * A recurring expense template (spec 018, FR-014). The daily generator creates
 * ONE expense per rule-period, keyed `recurring:{rule}:{period}` on
 * `expenses.source_key`, so retries and missed runs never duplicate. Quarterly
 * and yearly periods are anchored to the start date's month. Changing a rule
 * affects only periods not yet generated.
 */
@Index('IDX_recurring_expense_rules_tenant', ['tenantId', 'status'])
@Entity('recurring_expense_rules')
export class RecurringExpenseRule {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_recurring_expense_rules_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'categoryId' })
  categoryId!: string;

  @ManyToOne(() => ExpenseCategory, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'categoryId',
    foreignKeyConstraintName: 'FK_recurring_expense_rules_category',
  })
  category!: ExpenseCategory;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'varchar', length: 200 })
  payee!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'varchar', length: 8 })
  allocation!: ExpenseAllocationMode;

  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  allocations!: RecurringRuleAllocation[] | null;

  @Column({ type: 'varchar', length: 10 })
  frequency!: RecurringFrequency;

  @Column({ type: 'smallint', name: 'day_of_period' })
  dayOfPeriod!: number;

  @Column({ type: 'date', name: 'start_on' })
  startOn!: string;

  @Column({ type: 'date', name: 'end_on', nullable: true })
  endOn!: string | null;

  @Column({ type: 'varchar', length: 8, default: 'ACTIVE' })
  status!: RecurringStatus;

  /** Informational: idempotency comes from the expense `source_key`. */
  @Column({
    type: 'varchar',
    length: 7,
    name: 'last_generated_period',
    nullable: true,
  })
  lastGeneratedPeriod!: string | null;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
