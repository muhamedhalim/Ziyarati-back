import {
  Check,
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
import { TreasuryAccount } from './TreasuryAccount';

export const TREASURY_DIRECTIONS = ['IN', 'OUT'] as const;
export type TreasuryDirection = (typeof TREASURY_DIRECTIONS)[number];

export const TREASURY_CATEGORIES = [
  'PATIENT_COLLECTION',
  'GATEWAY_CAPTURE',
  'PAYOUT_RECEIVED',
  'PATIENT_REFUND',
  'EXPENSE_PAYMENT',
  'EXPENSE_REFUND',
  'COMPENSATION_PAYOUT',
  'TRANSFER',
  'OPENING_BALANCE',
  'ADJUSTMENT',
  'CASH_CLOSE_DIFFERENCE',
  'REVERSAL',
] as const;
export type TreasuryCategory = (typeof TREASURY_CATEGORIES)[number];

export const TREASURY_SOURCE_TYPES = [
  'payment',
  'refund',
  'settlement',
  'expense_payment',
  'compensation_payout',
  'transfer',
  'adjustment',
  'opening',
  'reversal',
] as const;
export type TreasurySourceType = (typeof TREASURY_SOURCE_TYPES)[number];

/**
 * One money movement of one account (spec 018, data-model §2.3). APPEND-ONLY: a
 * trigger (`trg_finance_append_only`) refuses UPDATE and DELETE; a correction is
 * a REVERSAL movement. Balance(account, D) = Σ IN − Σ OUT over
 * `business_date <= D`. `UNIQUE (tenantId, source_key)` makes every hook
 * idempotent: a replay finds the existing row.
 */
@Index('UQ_treasury_movements_source_key', ['tenantId', 'sourceKey'], {
  unique: true,
})
@Index('IDX_treasury_movements_account_date', [
  'tenantId',
  'accountId',
  'businessDate',
])
@Index('IDX_treasury_movements_occurred', ['tenantId', 'occurredAt'])
@Index('IDX_treasury_movements_source', ['tenantId', 'sourceType', 'sourceId'])
@Check('CHK_treasury_movements_amount', '"amount" > 0')
@Check('CHK_treasury_movements_direction', `"direction" IN ('IN','OUT')`)
@Entity('treasury_movements')
export class TreasuryMovement {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_treasury_movements_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'accountId' })
  accountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'accountId',
    foreignKeyConstraintName: 'FK_treasury_movements_account',
  })
  account!: TreasuryAccount;

  /** Denormalised from the account: the branch-scope filter. */
  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'varchar', length: 3 })
  direction!: TreasuryDirection;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'varchar', length: 32 })
  category!: TreasuryCategory;

  @Column({
    type: 'varchar',
    length: 16,
    name: 'payment_method',
    nullable: true,
  })
  paymentMethod!: string | null;

  @Column({ type: 'timestamptz', name: 'occurred_at' })
  occurredAt!: Date;

  /** Branch-local for cash boxes, the reporting timezone otherwise (R8). `YYYY-MM-DD`. */
  @Column({ type: 'date', name: 'business_date' })
  businessDate!: string;

  /** Set only when a closed month or day shifted the date. */
  @Column({ type: 'date', name: 'original_business_date', nullable: true })
  originalBusinessDate!: string | null;

  @Column({ type: 'varchar', length: 24, name: 'source_type' })
  sourceType!: TreasurySourceType;

  @Column({ type: 'uuid', name: 'source_id', nullable: true })
  sourceId!: string | null;

  @Column({ type: 'varchar', length: 120, name: 'source_key' })
  sourceKey!: string;

  /** Both legs of a transfer share it. */
  @Column({ type: 'uuid', name: 'transfer_group_id', nullable: true })
  transferGroupId!: string | null;

  @Column({ type: 'uuid', name: 'reverses_movement_id', nullable: true })
  reversesMovementId!: string | null;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  /**
   * The cash register shift that was OPEN on this cash box when the movement was
   * written (physical cash categories only). A trigger refuses a closed shift.
   */
  @Column({ type: 'uuid', name: 'shiftId', nullable: true })
  shiftId!: string | null;

  /** Required for ADJUSTMENT and REVERSAL. */
  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
