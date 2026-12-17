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

import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { Branch } from '../SaaS-Core/Branch';
import { Tenant } from '../SaaS-Core/Tenant';
import { TreasuryAccount } from './TreasuryAccount';

export const CASH_REGISTER_SHIFT_STATUSES = ['OPEN', 'CLOSED'] as const;
export type CashRegisterShiftStatus =
  (typeof CASH_REGISTER_SHIFT_STATUSES)[number];

/** Where the explanation of a variance stands; NONE while open and when the count matched. */
export const CASH_SHIFT_VARIANCE_STATUSES = [
  'NONE',
  'PENDING',
  'APPROVED',
  'REJECTED',
] as const;
export type CashShiftVarianceStatus =
  (typeof CASH_SHIFT_VARIANCE_STATUSES)[number];

const money = {
  type: 'decimal' as const,
  precision: 14,
  scale: 2,
  transformer: decimalTransformer,
};

/**
 * A cash register shift: one staff member's session on a branch cash box
 * (migration `1730191300000-CashRegisterShifts`). OPEN → CLOSED, once. The
 * opening count is fixed at open (a trigger refuses changing it); the closing
 * count, the server-computed expected amount and the difference are written once
 * at close, and a CLOSED shift is frozen except for the decision on its variance
 * (`variance_*`, migration `1730194700000-CashShiftVarianceReasons`; the reasons are
 * `CashShiftVarianceReason` rows). The cash it saw is every
 * `treasury_movements` row stamped with its id. At most one OPEN shift per cash
 * box and per staff member (partial unique indexes).
 */
@Index('UQ_cash_register_shifts_open_account', ['tenantId', 'accountId'], {
  unique: true,
  where: `"status" = 'OPEN'`,
})
@Index('UQ_cash_register_shifts_open_user', ['tenantId', 'openedByUserId'], {
  unique: true,
  where: `"status" = 'OPEN'`,
})
@Index('UQ_cash_register_shifts_open_key', ['tenantId', 'openIdempotencyKey'], {
  unique: true,
})
@Index('IDX_cash_register_shifts_branch_opened', [
  'tenantId',
  'branchId',
  'openedAt',
])
@Index('IDX_cash_register_shifts_user_opened', [
  'tenantId',
  'openedByUserId',
  'openedAt',
])
@Check('CHK_cash_register_shifts_status', `"status" IN ('OPEN','CLOSED')`)
@Check('CHK_cash_register_shifts_opening', `"opening_amount" >= 0`)
@Entity('cash_register_shifts')
export class CashRegisterShift {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_cash_register_shifts_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'branchId' })
  branchId!: string;

  @ManyToOne(() => Branch, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_cash_register_shifts_branch',
  })
  branch!: Branch;

  @Column({ type: 'uuid', name: 'accountId' })
  accountId!: string;

  @ManyToOne(() => TreasuryAccount, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'accountId',
    foreignKeyConstraintName: 'FK_cash_register_shifts_account',
  })
  account!: TreasuryAccount;

  @Column({ type: 'varchar', length: 8, default: 'OPEN' })
  status!: CashRegisterShiftStatus;

  @Column({ type: 'uuid', name: 'opened_by_user_id' })
  openedByUserId!: string;

  @Column({ type: 'timestamptz', name: 'opened_at', default: () => 'now()' })
  openedAt!: Date;

  /** The cash the opener counted in the drawer. Immutable once the shift is open. */
  @Column({ ...money, name: 'opening_amount' })
  openingAmount!: number;

  /** The cash box ledger balance at the moment of opening (for the opening variance). */
  @Column({ ...money, name: 'system_balance_at_open' })
  systemBalanceAtOpen!: number;

  @Column({ type: 'text', name: 'opening_note', nullable: true })
  openingNote!: string | null;

  @Column({ type: 'uuid', name: 'closed_by_user_id', nullable: true })
  closedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'closed_at', nullable: true })
  closedAt!: Date | null;

  @Column({ ...money, name: 'cash_in', nullable: true })
  cashIn!: number | null;

  @Column({ ...money, name: 'cash_out', nullable: true })
  cashOut!: number | null;

  /** opening + cash in − cash out, computed by the server from the ledger at close. */
  @Column({ ...money, name: 'expected_amount', nullable: true })
  expectedAmount!: number | null;

  @Column({ ...money, name: 'counted_amount', nullable: true })
  countedAmount!: number | null;

  /** counted − expected (CHECK-enforced). */
  @Column({ ...money, nullable: true })
  difference!: number | null;

  @Column({ type: 'text', name: 'closing_note', nullable: true })
  closingNote!: string | null;

  /** Closed by someone other than the opener (requires `cash_shift.manage`). */
  @Column({ type: 'boolean', name: 'closed_on_behalf', default: false })
  closedOnBehalf!: boolean;

  @Column({
    type: 'varchar',
    length: 10,
    name: 'variance_status',
    default: 'NONE',
  })
  varianceStatus!: CashShiftVarianceStatus;

  /** The current round of `cash_shift_variance_reasons`; 0 when there is no variance. */
  @Column({ type: 'int', name: 'variance_round', default: 0 })
  varianceRound!: number;

  @Column({ type: 'uuid', name: 'variance_decided_by_user_id', nullable: true })
  varianceDecidedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'variance_decided_at', nullable: true })
  varianceDecidedAt!: Date | null;

  @Column({ type: 'text', name: 'variance_decision_reason', nullable: true })
  varianceDecisionReason!: string | null;

  @Column({ type: 'varchar', length: 120, name: 'open_idempotency_key' })
  openIdempotencyKey!: string;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'close_idempotency_key',
    nullable: true,
  })
  closeIdempotencyKey!: string | null;

  @Column({ type: 'int', default: 1 })
  version!: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
