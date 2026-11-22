import {
  Check,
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

export const EXPENSE_KINDS = ['EXPENSE', 'REVERSAL'] as const;
export type ExpenseKind = (typeof EXPENSE_KINDS)[number];
export const EXPENSE_STATUSES = ['POSTED', 'VOID', 'REVERSED'] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];
export const EXPENSE_PAYMENT_STATUSES = [
  'UNPAID',
  'PARTIALLY_PAID',
  'PAID',
] as const;
export type ExpensePaymentStatus = (typeof EXPENSE_PAYMENT_STATUSES)[number];
export const EXPENSE_SOURCES = ['MANUAL', 'RECURRING', 'SYSTEM'] as const;
export type ExpenseSource = (typeof EXPENSE_SOURCES)[number];
export const EXPENSE_ALLOCATIONS = ['BRANCH', 'SHARED'] as const;
export type ExpenseAllocationMode = (typeof EXPENSE_ALLOCATIONS)[number];

/**
 * What the clinic spent (spec 018, data-model §2.4): an ACCRUAL record counted in
 * full on `incurred_on` (FR-017). IMMUTABLE except `status`, `paid_amount` and
 * `payment_status` (trigger `trg_expenses_column_guard`, no DELETE — FR-015). A
 * correction is a void (unpaid) or a REVERSAL row (negative amount, dated today).
 * `paid_amount` / `payment_status` have ONE writer: `syncExpenseBalance`.
 */
@Index('UQ_expenses_source_key', ['tenantId', 'sourceKey'], {
  unique: true,
  where: '"source_key" IS NOT NULL',
})
@Index('UQ_expenses_idempotency_key', ['tenantId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotency_key" IS NOT NULL',
})
@Index('IDX_expenses_incurred', ['tenantId', 'incurredOn'])
@Check(
  'CHK_expenses_amount',
  `("kind" = 'EXPENSE' AND "amount" > 0) OR ("kind" = 'REVERSAL' AND "amount" < 0 AND "reverses_expense_id" IS NOT NULL)`,
)
@Entity('expenses')
export class Expense {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_expenses_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'categoryId' })
  categoryId!: string;

  @ManyToOne(() => ExpenseCategory, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'categoryId',
    foreignKeyConstraintName: 'FK_expenses_category',
  })
  category!: ExpenseCategory;

  /** > 0 for an EXPENSE, < 0 for a REVERSAL. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'varchar', length: 10, default: 'EXPENSE' })
  kind!: ExpenseKind;

  @Column({ type: 'uuid', name: 'reverses_expense_id', nullable: true })
  reversesExpenseId!: string | null;

  /** Reporting-timezone date; the accrual date. `YYYY-MM-DD`. */
  @Column({ type: 'date', name: 'incurred_on' })
  incurredOn!: string;

  /** Set when an automatic source was shifted out of a closed month. */
  @Column({ type: 'date', name: 'original_incurred_on', nullable: true })
  originalIncurredOn!: string | null;

  @Column({ type: 'date', name: 'due_on', nullable: true })
  dueOn!: string | null;

  @Column({ type: 'varchar', length: 200 })
  payee!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'varchar', length: 8 })
  allocation!: ExpenseAllocationMode;

  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'varchar', length: 10, default: 'POSTED' })
  status!: ExpenseStatus;

  /** Single writer: `syncExpenseBalance`. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'paid_amount',
    default: 0,
    transformer: decimalTransformer,
  })
  paidAmount!: number;

  @Column({
    type: 'varchar',
    length: 16,
    name: 'payment_status',
    default: 'UNPAID',
  })
  paymentStatus!: ExpensePaymentStatus;

  @Column({ type: 'varchar', length: 10, default: 'MANUAL' })
  source!: ExpenseSource;

  @Column({ type: 'uuid', name: 'recurringRuleId', nullable: true })
  recurringRuleId!: string | null;

  /** `recurring:{rule}:{period}`, `payout:{settlement}:fee`. */
  @Column({ type: 'varchar', length: 120, name: 'source_key', nullable: true })
  sourceKey!: string | null;

  @Column({
    type: 'varchar',
    length: 128,
    name: 'idempotency_key',
    nullable: true,
  })
  idempotencyKey!: string | null;

  /** Private storage key (`<tenant>/expense_receipt/<uuid>.<ext>`). */
  @Column({
    type: 'varchar',
    length: 512,
    name: 'receipt_file_key',
    nullable: true,
  })
  receiptFileKey!: string | null;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
