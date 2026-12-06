import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

export const TRACKING_TARGET_TYPES = ['CLINIC', 'DOCTOR', 'SERVICE'] as const;
export type TrackingTargetType = (typeof TRACKING_TARGET_TYPES)[number];

/**
 * A clinic's campaign link (spec 022, T075): `book.ziyaratech.com/r/{code}` opens the clinic page,
 * a doctor or one of its services and remembers which campaign sent the visitor. The tags are
 * fixed at creation (source, medium, target); only the campaign name, content and the active flag
 * change. Holds no personal data.
 */
@Entity('tracking_links')
@Unique('UQ_tracking_links_code', ['code'])
@Index('IDX_tracking_links_tenant', ['tenant_id', 'created_at'])
@Check(
  'CHK_tracking_links_target',
  `("target_type" = 'CLINIC' AND "staff_profile_id" IS NULL AND "service_id" IS NULL)
   OR ("target_type" = 'DOCTOR' AND "staff_profile_id" IS NOT NULL AND "service_id" IS NULL)
   OR ("target_type" = 'SERVICE' AND "service_id" IS NOT NULL AND "staff_profile_id" IS NULL)`,
)
export class TrackingLink {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenant_id',
    foreignKeyConstraintName: 'FK_tracking_links_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  /** 10-character base62, random; the public part of the link. */
  @Column({ type: 'varchar', length: 10 })
  code!: string;

  @Column({ type: 'varchar', length: 10 })
  target_type!: TrackingTargetType;

  @Column({ type: 'uuid', nullable: true })
  staff_profile_id!: string | null;

  @Column({ type: 'uuid', nullable: true })
  service_id!: string | null;

  @Column({ type: 'varchar', length: 64 })
  utm_source!: string;

  @Column({ type: 'varchar', length: 64 })
  utm_medium!: string;

  @Column({ type: 'varchar', length: 100 })
  utm_campaign!: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  utm_content!: string | null;

  @Column({ type: 'boolean', default: true })
  is_active!: boolean;

  @Column({ type: 'uuid', nullable: true })
  created_by!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
