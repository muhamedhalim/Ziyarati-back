import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { Expense } from './Expense';

/**
 * One branch's share of an expense (spec 018, data-model §2.4). APPEND-ONLY. Σ
 * `amount` over an expense = its amount exactly. A BRANCH expense has one row
 * (100%), so branch queries read this one table. `branchId` NULL is the share no
 * branch owns (the payout-fee remainder, FR-016): "unattributed", visible to
 * clinic-wide callers only (FR-071). Negative on a REVERSAL.
 */
@Index('UQ_expense_allocations_branch', ['expenseId', 'branchId'], {
  unique: true,
  where: '"branchId" IS NOT NULL',
})
@Index('UQ_expense_allocations_unattributed', ['expenseId'], {
  unique: true,
  where: '"branchId" IS NULL',
})
@Index('IDX_expense_allocations_branch', ['tenantId', 'branchId'])
@Entity('expense_allocations')
export class ExpenseAllocation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_expense_allocations_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'expenseId' })
  expenseId!: string;

  @ManyToOne(() => Expense, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'expenseId',
    foreignKeyConstraintName: 'FK_expense_allocations_expense',
  })
  expense!: Expense;

  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
