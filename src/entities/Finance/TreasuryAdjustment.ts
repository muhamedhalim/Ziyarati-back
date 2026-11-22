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

export const TREASURY_ADJUSTMENT_SOURCES = [
  'MANUAL',
  'CASH_CLOSE',
  'CLEARING_OPENING',
] as const;
export type TreasuryAdjustmentSource =
  (typeof TREASURY_ADJUSTMENT_SOURCES)[number];

export const TREASURY_ADJUSTMENT_STATUSES = [
  'PROPOSED',
  'APPROVED',
  'REJECTED',
] as const;
export type TreasuryAdjustmentStatus =
  (typeof TREASURY_ADJUSTMENT_STATUSES)[number];

/**
 * A proposed correction of an account balance (spec 018, data-model §2.3):
 * PROPOSED → APPROVED (writes the movement and the transition in one
 * transaction) or REJECTED (no movement). Also carries the system-calculated
 * CLEARING_OPENING proposal (OD-11): at most one PROPOSED/APPROVED per account;
 * approval posts an OPENING_BALANCE movement keyed `opening:{accountId}`.
 */
@Index('UQ_treasury_adjustments_clearing_opening', ['accountId'], {
  unique: true,
  where: `"source" = 'CLEARING_OPENING' AND "status" IN ('PROPOSED','APPROVED')`,
})
@Index('UQ_treasury_adjustments_idem', ['tenantId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotency_key" IS NOT NULL',
})
@Index('IDX_treasury_adjustments_status', ['tenantId', 'status', 'createdAt'])
@Check('CHK_treasury_adjustments_amount', '"amount" <> 0')
@Entity('treasury_adjustments')
export class TreasuryAdjustment {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_treasury_adjustments_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'accountId' })
  accountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'accountId',
    foreignKeyConstraintName: 'FK_treasury_adjustments_account',
  })
  account!: TreasuryAccount;

  /** Signed, never zero. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'varchar', length: 16, default: 'MANUAL' })
  source!: TreasuryAdjustmentSource;

  /** CLEARING_OPENING: the included payment ids and exclusions (no PII). */
  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  /** The cash close this CASH_CLOSE adjustment belongs to (FK from the CashClose migration). */
  @Column({ type: 'uuid', name: 'cashClosingId', nullable: true })
  cashClosingId!: string | null;

  @Column({ type: 'varchar', length: 10, default: 'PROPOSED' })
  status!: TreasuryAdjustmentStatus;

  @Column({ type: 'text' })
  reason!: string;

  /** NULL = the system (the clearing opening proposal). */
  @Column({ type: 'uuid', name: 'proposed_by_user_id', nullable: true })
  proposedByUserId!: string | null;

  @Column({ type: 'uuid', name: 'decided_by_user_id', nullable: true })
  decidedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'decided_at', nullable: true })
  decidedAt!: Date | null;

  @Column({ type: 'text', name: 'decision_reason', nullable: true })
  decisionReason!: string | null;

  /** Set on approval: the posted movement. */
  @Column({ type: 'uuid', name: 'movementId', nullable: true })
  movementId!: string | null;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'idempotency_key',
    nullable: true,
  })
  idempotencyKey!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
