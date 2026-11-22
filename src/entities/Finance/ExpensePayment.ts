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
import { TreasuryAccount } from './TreasuryAccount';
import { TreasuryMovement } from './TreasuryMovement';

/**
 * A payment of an expense (amount > 0) or a payee refund (amount < 0, reverses a
 * payment) — spec 018, data-model §2.4. APPEND-ONLY. Each is written in the same
 * transaction as its treasury movement (FR-013): a payment is OUT of the account,
 * a payee refund IN.
 */
@Index(
  'UQ_expense_payments_idempotency_key',
  ['tenantId', 'idempotencyKey'],
  { unique: true, where: '"idempotency_key" IS NOT NULL' },
)
@Index('UQ_expense_payments_movement', ['treasuryMovementId'], { unique: true })
@Index('IDX_expense_payments_expense', ['expenseId'])
@Entity('expense_payments')
export class ExpensePayment {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_expense_payments_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'expenseId' })
  expenseId!: string;

  @ManyToOne(() => Expense, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'expenseId',
    foreignKeyConstraintName: 'FK_expense_payments_expense',
  })
  expense!: Expense;

  /** > 0 payment, < 0 payee refund. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'date', name: 'paid_on' })
  paidOn!: string;

  @Column({ type: 'varchar', length: 16 })
  method!: string;

  @Column({ type: 'uuid', name: 'treasuryAccountId' })
  treasuryAccountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'treasuryAccountId',
    foreignKeyConstraintName: 'FK_expense_payments_account',
  })
  treasuryAccount!: TreasuryAccount;

  @Column({ type: 'uuid', name: 'treasuryMovementId' })
  treasuryMovementId!: string;

  @ManyToOne(() => TreasuryMovement, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'treasuryMovementId',
    foreignKeyConstraintName: 'FK_expense_payments_movement',
  })
  treasuryMovement!: TreasuryMovement;

  @Column({ type: 'uuid', name: 'reverses_payment_id', nullable: true })
  reversesPaymentId!: string | null;

  @Column({
    type: 'varchar',
    length: 128,
    name: 'idempotency_key',
    nullable: true,
  })
  idempotencyKey!: string | null;

  /** Required on a payee refund. */
  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
