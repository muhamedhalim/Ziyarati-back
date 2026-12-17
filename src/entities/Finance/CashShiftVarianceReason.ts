import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { Tenant } from '../SaaS-Core/Tenant';
import { CashRegisterShift } from './CashRegisterShift';

/**
 * One reason behind the variance of a closed cash register shift: how much of the
 * shortage (or surplus) it explains, and why (migration
 * `1730194700000-CashShiftVarianceReasons`). APPEND-ONLY (a trigger refuses UPDATE
 * and DELETE). The lines of a `round` add up to the absolute variance; when an
 * approver rejects the explanation the next recording is a new round, so every
 * version is kept.
 */
@Index(
  'UQ_cash_shift_variance_reasons_line',
  ['tenantId', 'shiftId', 'round', 'position'],
  { unique: true },
)
@Check('CHK_cash_shift_variance_reasons_amount', '"amount" > 0')
@Check(
  'CHK_cash_shift_variance_reasons_order',
  '"round" >= 1 AND "position" >= 1',
)
@Entity('cash_shift_variance_reasons')
export class CashShiftVarianceReason {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_cash_shift_variance_reasons_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'shiftId' })
  shiftId!: string;

  @ManyToOne(() => CashRegisterShift, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'shiftId',
    foreignKeyConstraintName: 'FK_cash_shift_variance_reasons_shift',
  })
  shift!: CashRegisterShift;

  @Column({ type: 'int' })
  round!: number;

  @Column({ type: 'int' })
  position!: number;

  /** Always positive; the sign is the sign of the shift's `difference`. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'uuid', name: 'recorded_by_user_id' })
  recordedByUserId!: string;

  @Column({
    type: 'timestamptz',
    name: 'recorded_at',
    default: () => 'now()',
  })
  recordedAt!: Date;
}
