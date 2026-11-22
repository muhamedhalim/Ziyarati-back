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
import { Branch } from '../SaaS-Core/Branch';
import { TreasuryAccount } from './TreasuryAccount';

export const CASH_CLOSING_STATUSES = [
  'OPEN',
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
] as const;
export type CashClosingStatus = (typeof CASH_CLOSING_STATUSES)[number];

/**
 * The daily close of one branch cash box (spec 018, data-model §2.3, FR-039a):
 * OPEN (created on the first preview or submit) → SUBMITTED → APPROVED, or
 * SUBMITTED → REJECTED → (recount) SUBMITTED. At most one per cash box and
 * branch-local business date. The latest SUBMITTED / APPROVED date of a cash box
 * is the cash-day rule's cut-off (FR-039f); each submission is a separate
 * append-only row (`CashClosingSubmission`).
 */
@Index(
  'UQ_cash_closings_account_date',
  ['tenantId', 'accountId', 'businessDate'],
  {
    unique: true,
  },
)
@Index(
  'IDX_cash_closings_latest_closed',
  ['tenantId', 'accountId', 'businessDate'],
  {
    where: `"status" IN ('SUBMITTED','APPROVED')`,
  },
)
@Index('IDX_cash_closings_branch_date', [
  'tenantId',
  'branchId',
  'businessDate',
])
@Index('IDX_cash_closings_pending', ['tenantId', 'status'], {
  where: `"status" = 'SUBMITTED'`,
})
@Check(
  'CHK_cash_closings_status',
  `"status" IN ('OPEN','SUBMITTED','APPROVED','REJECTED')`,
)
@Entity('cash_closings')
export class CashClosing {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_cash_closings_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'branchId' })
  branchId!: string;

  @ManyToOne(() => Branch, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_cash_closings_branch',
  })
  branch!: Branch;

  @Column({ type: 'uuid', name: 'accountId' })
  accountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'accountId',
    foreignKeyConstraintName: 'FK_cash_closings_account',
  })
  account!: TreasuryAccount;

  /** Branch-local `YYYY-MM-DD`. */
  @Column({ type: 'date', name: 'business_date' })
  businessDate!: string;

  @Column({ type: 'varchar', length: 10, default: 'OPEN' })
  status!: CashClosingStatus;

  @Column({ type: 'uuid', name: 'latest_submission_id', nullable: true })
  latestSubmissionId!: string | null;

  /** NULL with APPROVED = the system approved a zero-difference close (OD-5). */
  @Column({ type: 'uuid', name: 'decided_by_user_id', nullable: true })
  decidedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'decided_at', nullable: true })
  decidedAt!: Date | null;

  @Column({ type: 'text', name: 'decision_reason', nullable: true })
  decisionReason!: string | null;

  @Column({ type: 'int', default: 1 })
  version!: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
