import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export type ZatcaStage = 'OFF' | 'SIMULATION' | 'PRODUCTION';

/**
 * A clinic's current tax identity and its VAT-invoicing switch (spec 021). The switch is OFF until
 * an operator turns it on; the clinic itself cannot.
 */
@Entity('tenant_tax_profiles')
export class TenantTaxProfile {
  @PrimaryColumn({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'uuid', nullable: true })
  current_version_id!: string | null;

  @Column({ type: 'boolean', default: false })
  vat_invoicing_enabled!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  vat_invoicing_changed_at!: Date | null;

  /** Which Wafeq environment the clinic may use (OFF = none). Only an operator changes it. */
  @Column({ type: 'varchar', length: 12, default: 'OFF' })
  zatca_stage!: ZatcaStage;

  @Column({ type: 'timestamptz', nullable: true })
  zatca_stage_changed_at!: Date | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
