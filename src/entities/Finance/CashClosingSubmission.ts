import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { CashClosing } from './CashClosing';

const money = {
  type: 'decimal' as const,
  precision: 14,
  scale: 2,
  transformer: decimalTransformer,
};

/**
 * One submission of a cash close (spec 018, FR-039e). APPEND-ONLY (a trigger
 * refuses UPDATE and DELETE): the server-computed expected amount with its
 * components, the counted amount, the difference and the reason are kept
 * forever; a recount after a rejection adds a new row. `adjustmentId` is the
 * PROPOSED CASH_CLOSE adjustment of a non-zero difference.
 */
@Index('UQ_cash_closing_submissions_idem', ['tenantId', 'idempotencyKey'], {
  unique: true,
})
@Index('IDX_cash_closing_submissions_closing', [
  'tenantId',
  'cashClosingId',
  'submittedAt',
])
@Check('CHK_cash_closing_submissions_counted', '"counted_amount" >= 0')
@Check(
  'CHK_cash_closing_submissions_difference',
  '"difference" = "counted_amount" - "expected_amount"',
)
@Entity('cash_closing_submissions')
export class CashClosingSubmission {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_cash_closing_submissions_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'cashClosingId' })
  cashClosingId!: string;

  @ManyToOne(() => CashClosing, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'cashClosingId',
    foreignKeyConstraintName: 'FK_cash_closing_submissions_closing',
  })
  cashClosing!: CashClosing;

  @Column({ ...money, name: 'opening_amount' })
  openingAmount!: number;

  @Column({ ...money, name: 'cash_in' })
  cashIn!: number;

  @Column({ ...money, name: 'cash_out' })
  cashOut!: number;

  @Column({ ...money, name: 'expected_amount' })
  expectedAmount!: number;

  @Column({ ...money, name: 'counted_amount' })
  countedAmount!: number;

  /** counted − expected. */
  @Column(money)
  difference!: number;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  /** The PROPOSED CASH_CLOSE adjustment (non-zero difference only). */
  @Column({ type: 'uuid', name: 'adjustmentId', nullable: true })
  adjustmentId!: string | null;

  @Column({ type: 'uuid', name: 'submitted_by_user_id', nullable: true })
  submittedByUserId!: string | null;

  @Column({
    type: 'timestamptz',
    name: 'submitted_at',
    default: () => 'now()',
  })
  submittedAt!: Date;

  @Column({ type: 'varchar', length: 120, name: 'idempotency_key' })
  idempotencyKey!: string;
}
