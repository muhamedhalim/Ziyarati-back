import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { User } from '../Auth&RBAC/User';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * One row per clinic of finance configuration (spec 018, data-model §2.1).
 * Created for every tenant by the `FinanceFoundation` migration and lazily for
 * tenants created later (`readFinanceSettings`).
 */
@Check('CHK_tenant_finance_settings_limit', '"receptionist_expense_limit" >= 0')
@Entity('tenant_finance_settings')
export class TenantFinanceSettings {
  @PrimaryColumn('uuid', { name: 'tenantId' })
  tenantId!: string;

  @OneToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_tenant_finance_settings_tenant',
  })
  tenant!: Tenant;

  /** Treasury go-live (Q4, R11). NULL = not released: treasury hooks write nothing. */
  @Column({
    type: 'timestamptz',
    name: 'treasury_tracking_started_at',
    nullable: true,
  })
  treasuryTrackingStartedAt!: Date | null;

  /** Compensation go-live. NULL = not released. */
  @Column({
    type: 'timestamptz',
    name: 'compensation_tracking_started_at',
    nullable: true,
  })
  compensationTrackingStartedAt!: Date | null;

  /** FR-063: per-expense maximum for limited creators, clinic currency. 0 = cannot create. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'receptionist_expense_limit',
    default: 0,
    transformer: decimalTransformer,
  })
  receptionistExpenseLimit!: number;

  /** FK to `treasury_accounts` (`Treasury1730185500000`); must be a BANK of the tenant. */
  @Column({ type: 'uuid', name: 'default_bank_account_id', nullable: true })
  defaultBankAccountId!: string | null;

  @Column({ type: 'uuid', name: 'updated_by_user_id', nullable: true })
  updatedByUserId!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'updated_by_user_id',
    foreignKeyConstraintName: 'FK_tenant_finance_settings_updated_by',
  })
  updatedBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
