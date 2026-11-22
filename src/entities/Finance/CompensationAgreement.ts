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

export const COMPENSATION_AGREEMENT_SOURCES = [
  'MANUAL',
  'MIGRATED',
  'LEGACY_API',
] as const;
export type CompensationAgreementSource =
  (typeof COMPENSATION_AGREEMENT_SOURCES)[number];

const money = {
  type: 'decimal' as const,
  precision: 14,
  scale: 2,
  transformer: decimalTransformer,
};

/**
 * One VERSION of a doctor's compensation agreement (spec 018, data-model §2.5,
 * FR-021). APPEND-ONLY (a trigger refuses UPDATE and DELETE): a change is a new
 * version effective from a later date, so the entries already earned never move.
 * `staffId` references `staff_profiles` by column only (the doctor row is read
 * through its own module).
 */
@Index(
  'UQ_compensation_agreements_staff_from',
  ['tenantId', 'staffId', 'effectiveFrom'],
  { unique: true },
)
@Check(
  'CHK_compensation_agreements_source',
  `"source" IN ('MANUAL','MIGRATED','LEGACY_API')`,
)
@Check(
  'CHK_compensation_agreements_amounts',
  `("periodic_amount" IS NULL OR "periodic_amount" >= 0) AND ("monthly_minimum" IS NULL OR "monthly_minimum" >= 0)`,
)
@Entity('compensation_agreements')
export class CompensationAgreement {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_compensation_agreements_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'staffId' })
  staffId!: string;

  /** Clinic-local `YYYY-MM-DD`; OD-8: today or later when created (a migrated v1 uses the tracking start). */
  @Column({ type: 'date', name: 'effective_from' })
  effectiveFrom!: string;

  @Column({ ...money, name: 'periodic_amount', nullable: true })
  periodicAmount!: number | null;

  @Column({ ...money, name: 'monthly_minimum', nullable: true })
  monthlyMinimum!: number | null;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'varchar', length: 12, default: 'MANUAL' })
  source!: CompensationAgreementSource;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
