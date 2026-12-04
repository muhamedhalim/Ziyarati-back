import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

export type ZatcaAccountStatus =
  | 'CREATING'
  | 'ACTIVE'
  | 'FAILED'
  | 'ARCHIVED'
  | 'NEEDS_REVIEW';

/**
 * A clinic's Wafeq Connected Account in one environment (spec 021). The provider id never leaves
 * the backend.
 */
@Entity('zatca_connected_accounts')
@Unique('UQ_zatca_accounts_id_tenant_env', ['id', 'tenantId', 'environment'])
@Index('UQ_zatca_accounts_current', ['tenantId', 'environment'], {
  unique: true,
  where: `"status" <> 'ARCHIVED'`,
})
@Index('UQ_zatca_accounts_provider_id', ['environment', 'wafeq_account_id'], {
  unique: true,
  where: `"status" <> 'ARCHIVED'`,
})
export class ZatcaConnectedAccount {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'varchar', length: 10 })
  environment!: 'simulation' | 'production';

  @Column({ type: 'varchar', length: 16 })
  status!: ZatcaAccountStatus;

  /** The taxpayer the account was made for; the profile's number may have changed since. */
  @Column({ type: 'varchar', length: 15 })
  vat_number!: string;

  @Column({ type: 'varchar', length: 80, nullable: true })
  wafeq_account_id!: string | null;

  /** A short code only, never a provider message. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  failure_code!: string | null;

  /** When the latest provider call for this row began. */
  @Column({ type: 'timestamptz', default: () => 'now()' })
  attempt_started_at!: Date;

  /** Set when the first device becomes active; obligations start from here (phase 5). */
  @Column({ type: 'timestamptz', nullable: true })
  reporting_started_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_synced_at!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  created_by_user_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
