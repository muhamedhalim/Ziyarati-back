import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesAuthorizationItem } from './NphiesAuthorizationItem';

/**
 * Links a line of a prior authorization to a service of an appointment (the encounter), many to many (task T112).
 * The appointment side has no foreign key, by design (history survives an edited appointment, as with
 * `nphies_claims.appointment_id`); a trigger refuses a service or an appointment of another tenant.
 */
@Index(
  'UQ_nphies_authorization_item_links_pair',
  ['authorizationItemId', 'appointmentServiceId'],
  { unique: true },
)
@Index('IDX_nphies_authorization_item_links_service', [
  'tenantId',
  'appointmentServiceId',
])
@Index('IDX_nphies_authorization_item_links_appointment', [
  'tenantId',
  'appointmentId',
])
@Entity('nphies_authorization_item_links')
export class NphiesAuthorizationItemLink {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'authorization_item_id' })
  authorizationItemId!: string;

  /** The existing appointment service id. No foreign key, by design. */
  @Column({ type: 'uuid', name: 'appointment_service_id' })
  appointmentServiceId!: string;

  /** The existing appointment id (the encounter). No foreign key, by design. */
  @Column({ type: 'uuid', name: 'appointment_id' })
  appointmentId!: string;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_authorization_item_links_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesAuthorizationItem, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'authorization_item_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_authorization_item_links_item',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_authorization_item_links_item',
    },
  ])
  item!: NphiesAuthorizationItem;
}
