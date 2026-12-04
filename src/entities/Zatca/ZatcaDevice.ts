import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

export type ZatcaDeviceStatus =
  | 'REGISTERING'
  | 'ACTIVE'
  | 'FAILED'
  | 'UNKNOWN'
  | 'REVOKED';

/** The states in which a device holds its branch's (or the default) slot. */
export const LIVE_DEVICE_STATUSES: readonly ZatcaDeviceStatus[] = [
  'REGISTERING',
  'ACTIVE',
  'UNKNOWN',
];

/**
 * A ZATCA device (EGS unit) registered through Wafeq (spec 021). `branch_id` NULL is the
 * clinic-wide default device. The one-time password used to register it is never stored.
 */
@Entity('zatca_devices')
@Unique('UQ_zatca_devices_id_tenant', ['id', 'tenantId'])
@Unique('UQ_zatca_devices_common_name', ['environment', 'common_name'])
@Index('IDX_zatca_devices_tenant', ['tenantId', 'created_at'])
export class ZatcaDevice {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'uuid' })
  connected_account_id!: string;

  @Column({ type: 'varchar', length: 10 })
  environment!: 'simulation' | 'production';

  @Column({ type: 'uuid', nullable: true })
  branch_id!: string | null;

  /** What was sent as `X-ZATCA-Branch` (printable ASCII). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  branch_label!: string | null;

  /** Deterministic, so an interrupted registration can be found again at the provider. */
  @Column({ type: 'varchar', length: 64 })
  common_name!: string;

  @Column({ type: 'varchar', length: 80, nullable: true })
  wafeq_device_id!: string | null;

  @Column({ type: 'varchar', length: 16 })
  status!: ZatcaDeviceStatus;

  @Column({ type: 'varchar', length: 64, nullable: true })
  failure_code!: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  attempt_started_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  registered_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  renewed_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  revoked_at!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  revoked_by!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  revoke_reason!: string | null;

  @Column({ type: 'uuid', nullable: true })
  created_by_user_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
