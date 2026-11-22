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
import { TreasuryAccount } from './TreasuryAccount';
import { TreasuryMovement } from './TreasuryMovement';

export const COMPENSATION_PAYOUT_STATUSES = [
  'REQUESTED',
  'EXECUTED',
  'REJECTED',
] as const;
export type CompensationPayoutStatus =
  (typeof COMPENSATION_PAYOUT_STATUSES)[number];

/**
 * A payout of a doctor's pending balance (spec 018, data-model §2.5, FR-027):
 * REQUESTED → EXECUTED (the treasury OUT movement is written in the same
 * transaction) | REJECTED. A request does not reserve the balance; the pending
 * check happens at execution. A trigger forbids DELETE, changing the requested
 * columns and leaving a final state.
 */
@Index('UQ_compensation_payouts_idem', ['tenantId', 'idempotencyKey'], {
  unique: true,
})
@Index('IDX_compensation_payouts_staff_status', [
  'tenantId',
  'staffId',
  'status',
])
@Check('CHK_compensation_payouts_amount', '"amount" > 0')
@Check(
  'CHK_compensation_payouts_status',
  `"status" IN ('REQUESTED','EXECUTED','REJECTED')`,
)
@Entity('compensation_payouts')
export class CompensationPayout {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_compensation_payouts_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'staffId' })
  staffId!: string;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  /** Allows an amount above the pending balance (needs a note). */
  @Column({ type: 'boolean', name: 'is_advance', default: false })
  isAdvance!: boolean;

  @Column({ type: 'varchar', length: 10, default: 'REQUESTED' })
  status!: CompensationPayoutStatus;

  @Column({ type: 'uuid', name: 'treasuryAccountId' })
  treasuryAccountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'treasuryAccountId',
    foreignKeyConstraintName: 'FK_compensation_payouts_account',
  })
  treasuryAccount!: TreasuryAccount;

  /** Set on execute. */
  @Column({ type: 'uuid', name: 'treasuryMovementId', nullable: true })
  treasuryMovementId!: string | null;

  @ManyToOne(() => TreasuryMovement, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'treasuryMovementId',
    foreignKeyConstraintName: 'FK_compensation_payouts_movement',
  })
  treasuryMovement!: TreasuryMovement | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'uuid', name: 'requested_by_user_id', nullable: true })
  requestedByUserId!: string | null;

  @Column({ type: 'uuid', name: 'executed_by_user_id', nullable: true })
  executedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'executed_at', nullable: true })
  executedAt!: Date | null;

  @Column({ type: 'text', name: 'decision_reason', nullable: true })
  decisionReason!: string | null;

  @Column({ type: 'varchar', length: 128, name: 'idempotency_key' })
  idempotencyKey!: string;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
