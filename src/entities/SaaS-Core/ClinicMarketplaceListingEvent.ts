import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from './Tenant';
import type { ListingStatus } from './ClinicMarketplaceListing';

export const LISTING_EVENT_ACTIONS = [
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
  'CHANGES_REQUESTED',
  'SUSPENDED',
  'REINSTATED',
  'GRANDFATHERED',
] as const;
export type ListingEventAction = (typeof LISTING_EVENT_ACTIONS)[number];

/** Append-only history of a clinic's marketplace listing (spec 022, data-model.md §6). */
@Entity('clinic_marketplace_listing_events')
@Index('IDX_clinic_marketplace_listing_events_tenant', [
  'tenant_id',
  'created_at',
])
export class ClinicMarketplaceListingEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenant_id',
    foreignKeyConstraintName: 'FK_clinic_marketplace_listing_events_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  @Column({ type: 'varchar', length: 24 })
  action!: ListingEventAction;

  @Column({ type: 'varchar', length: 24, nullable: true })
  from_status!: ListingStatus | null;

  @Column({ type: 'varchar', length: 24 })
  to_status!: ListingStatus;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  /** The acting user (clinic staff or super admin); null for the grandfather step. */
  @Column({ type: 'uuid', nullable: true })
  acted_by!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
