import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
  VersionColumn,
} from 'typeorm';

import { Tenant } from './Tenant';

export const LISTING_STATUSES = [
  'DRAFT',
  'PENDING_REVIEW',
  'CHANGES_REQUESTED',
  'APPROVED',
  'REJECTED',
  'SUSPENDED',
] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

/** One readiness requirement as recorded at submission / decision time. */
export interface ReadinessItem {
  code: string;
  met: boolean;
}

/**
 * A clinic's ZiyaraBooking marketplace listing (spec 022, data-model.md §6). One row per clinic.
 * Its status is independent of tenant approval, subscription and the clinic's booking toggle; the
 * public gate (`clinicIsMarketplaceApproved`) offers a clinic only while this is APPROVED.
 * Written only by `MarketplaceListingService`, which enforces the state machine.
 */
@Entity('clinic_marketplace_listings')
@Unique('UQ_clinic_marketplace_listings_tenant', ['tenant_id'])
@Index('IDX_clinic_marketplace_listings_status', ['status', 'updated_at'])
export class ClinicMarketplaceListing {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenant_id',
    foreignKeyConstraintName: 'FK_clinic_marketplace_listings_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  @Column({ type: 'varchar', length: 24, default: 'DRAFT' })
  status!: ListingStatus;

  @Column({ type: 'text', nullable: true })
  description_ar!: string | null;

  @Column({ type: 'text', nullable: true })
  description_en!: string | null;

  /** Reserved for the cover image (spec 022 T036/T038); not written yet. */
  @Column({ type: 'varchar', nullable: true })
  cover_storage_key!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  submitted_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  decided_at!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  decided_by!: string | null;

  @Column({ type: 'text', nullable: true })
  decision_reason!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  requested_items!: string[] | null;

  @Column({ type: 'jsonb', nullable: true })
  readiness_snapshot!: ReadinessItem[] | null;

  @Column({ type: 'boolean', default: false })
  needs_recheck!: boolean;

  @VersionColumn({ default: 1 })
  version!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
