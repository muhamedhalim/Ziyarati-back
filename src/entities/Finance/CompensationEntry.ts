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

export const COMPENSATION_ENTRY_KINDS = [
  'EARNED',
  'REFUND_DEDUCTION',
  'PERIODIC',
  'MINIMUM_TOPUP',
  'ADJUSTMENT',
  'OPENING_BALANCE',
] as const;
export type CompensationEntryKind = (typeof COMPENSATION_ENTRY_KINDS)[number];

/**
 * One line of a doctor's compensation ledger (spec 018, data-model §2.5).
 * APPEND-ONLY: a correction is a new entry (a REFUND_DEDUCTION references the
 * EARNED one through `reverses_entry_id`). `snapshot` keeps the agreement
 * version, rule, rate, basis and amounts at the time, so a later agreement
 * change never alters it (FR-022a). `source_key` makes every writer idempotent:
 * `visit-line:{aps}`, `refund:{refund}:line:{aps}`, `periodic:{staff}:{YYYY-MM}`,
 * `minimum:{staff}:{YYYY-MM}`, `opening:{staff}`, `adjustment:{idempotencyKey}`.
 * Pending(staff) = Σ entries − Σ EXECUTED payouts.
 */
@Index('UQ_compensation_entries_source_key', ['tenantId', 'sourceKey'], {
  unique: true,
})
@Index('IDX_compensation_entries_staff_date', [
  'tenantId',
  'staffId',
  'earnedOn',
])
@Check(
  'CHK_compensation_entries_kind',
  `"kind" IN ('EARNED','REFUND_DEDUCTION','PERIODIC','MINIMUM_TOPUP','ADJUSTMENT','OPENING_BALANCE')`,
)
@Check(
  'CHK_compensation_entries_sign',
  `("kind" = 'EARNED' AND "amount" >= 0) OR ("kind" = 'REFUND_DEDUCTION' AND "amount" < 0) OR ("kind" IN ('PERIODIC','MINIMUM_TOPUP') AND "amount" > 0) OR ("kind" IN ('ADJUSTMENT','OPENING_BALANCE') AND "amount" <> 0)`,
)
@Check(
  'CHK_compensation_entries_adjustment_reason',
  `"kind" <> 'ADJUSTMENT' OR ("reason" IS NOT NULL AND length(btrim("reason")) >= 3)`,
)
@Entity('compensation_entries')
export class CompensationEntry {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_compensation_entries_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'staffId' })
  staffId!: string;

  /** The visit's branch; NULL for periodic, minimum, adjustment and opening entries. */
  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'varchar', length: 16 })
  kind!: CompensationEntryKind;

  /** Signed: earnings positive, refund deductions negative. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  /** Clinic-local `YYYY-MM-DD`. */
  @Column({ type: 'date', name: 'earned_on' })
  earnedOn!: string;

  /** Set only when a closed month shifted the date. */
  @Column({ type: 'date', name: 'original_earned_on', nullable: true })
  originalEarnedOn!: string | null;

  @Column({ type: 'uuid', name: 'appointmentId', nullable: true })
  appointmentId!: string | null;

  @Column({ type: 'uuid', name: 'appointmentServiceId', nullable: true })
  appointmentServiceId!: string | null;

  @Column({ type: 'uuid', name: 'refundId', nullable: true })
  refundId!: string | null;

  @Column({ type: 'uuid', name: 'agreementId', nullable: true })
  agreementId!: string | null;

  @Column({ type: 'uuid', name: 'reverses_entry_id', nullable: true })
  reversesEntryId!: string | null;

  /** `YYYY-MM` of a PERIODIC / MINIMUM_TOPUP entry. */
  @Column({ type: 'char', length: 7, nullable: true })
  period!: string | null;

  @Column({ type: 'jsonb' })
  snapshot!: Record<string, unknown>;

  @Column({ type: 'varchar', length: 140, name: 'source_key' })
  sourceKey!: string;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  /** Required (3+ characters) for ADJUSTMENT. */
  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
