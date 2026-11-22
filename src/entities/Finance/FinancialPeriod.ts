import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

export type FinancialPeriodStatus = 'CLOSED' | 'REOPENED';

/**
 * A closed (or reopened) financial month (spec 018, Q3). `snapshot` holds the
 * base aggregate rows at the grain of research R12 — never rendered tiles — plus
 * month-end balances and receivables. `version` is the optimistic lock.
 */
@Unique('UQ_financial_periods_tenant_period', ['tenantId', 'period'])
@Check(
  'CHK_financial_periods_period',
  `"period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
)
@Check('CHK_financial_periods_status', `"status" IN ('CLOSED', 'REOPENED')`)
@Entity('financial_periods')
export class FinancialPeriod {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_financial_periods_tenant',
  })
  tenant!: Tenant;

  /** `YYYY-MM` in the clinic reporting timezone. */
  @Column({ type: 'char', length: 7 })
  period!: string;

  @Column({ type: 'varchar', length: 12 })
  status!: FinancialPeriodStatus;

  @Column({ type: 'timestamptz', name: 'closed_at', nullable: true })
  closedAt!: Date | null;

  @Column({ type: 'uuid', name: 'closed_by_user_id', nullable: true })
  closedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'reopened_at', nullable: true })
  reopenedAt!: Date | null;

  @Column({ type: 'uuid', name: 'reopened_by_user_id', nullable: true })
  reopenedByUserId!: string | null;

  @Column({ type: 'text', name: 'reopen_reason', nullable: true })
  reopenReason!: string | null;

  @Column({ type: 'jsonb' })
  snapshot!: Record<string, unknown>;

  @Column({ type: 'int', default: 1 })
  version!: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
