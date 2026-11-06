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
import { StaffProfile } from './StaffProfile';

export enum StaffTargetPeriod {
  DAILY = 'DAILY',
  WEEKLY = 'WEEKLY',
  MONTHLY = 'MONTHLY',
}

/**
 * One goal row for one staff member and ONE concrete calendar period.
 *
 * `period_start` / `period_end` are the clinic's LOCAL calendar dates
 * (inclusive, `date` columns — no time zone baked in); the instants they cover
 * are derived at read time from the clinic's reporting timezone. A row holds
 * the appointment goal, the revenue goal, or both (`NULL` = not set).
 *
 * Uniqueness: one row per (tenant, staff, period type, period start), so the
 * same staff member can hold independent daily / weekly / monthly goals and
 * the same goal can never be created twice.
 */
@Entity('staff_targets')
@Check(
  'CHK_staff_targets_type',
  `"period_type" IN ('DAILY','WEEKLY','MONTHLY')`,
)
@Check('CHK_staff_targets_period', `"period_end" >= "period_start"`)
@Check(
  'CHK_staff_targets_values',
  `("appointment_target" IS NULL OR "appointment_target" >= 0) AND ("revenue_target" IS NULL OR "revenue_target" >= 0)`,
)
@Check(
  'CHK_staff_targets_any',
  `"appointment_target" IS NOT NULL OR "revenue_target" IS NOT NULL`,
)
@Index(
  'uq_staff_targets_period',
  ['tenant_id', 'staff_id', 'period_type', 'period_start'],
  { unique: true },
)
@Index('idx_staff_targets_tenant_period', [
  'tenant_id',
  'period_type',
  'period_start',
])
export class StaffTarget {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  @ManyToOne(() => Tenant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenant_id' })
  tenant?: Tenant;

  @Column({ type: 'uuid' })
  staff_id!: string;

  @ManyToOne(() => StaffProfile, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'staff_id' })
  staff?: StaffProfile;

  @Column({ type: 'varchar', length: 8 })
  period_type!: StaffTargetPeriod;

  /** Local calendar date 'YYYY-MM-DD' (inclusive). */
  @Column({ type: 'date' })
  period_start!: string;

  /** Local calendar date 'YYYY-MM-DD' (inclusive). */
  @Column({ type: 'date' })
  period_end!: string;

  /** Completed-appointment goal; NULL = not set. */
  @Column({ type: 'int', nullable: true })
  appointment_target!: number | null;

  /** Net-collected-revenue goal in the clinic's currency; numeric comes back
   *  as a string — never parsed to a float for storage. */
  @Column({ type: 'numeric', precision: 14, scale: 2, nullable: true })
  revenue_target!: string | null;

  @Column({ type: 'uuid', nullable: true })
  created_by!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updated_by!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
