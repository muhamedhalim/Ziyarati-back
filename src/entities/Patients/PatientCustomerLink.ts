import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Customer } from '../CRM/Customer';
import { Tenant } from '../SaaS-Core/Tenant';

export const PATIENT_LINK_RELATIONSHIPS = [
  'SELF',
  'DEPENDENT',
  'SAME_PHONE_UNCLAIMED',
] as const;
export type PatientLinkRelationship =
  (typeof PATIENT_LINK_RELATIONSHIPS)[number];

export const PATIENT_LINK_SOURCES = [
  'OTP_PHONE_MATCH',
  'PORTAL_BOOKING',
  'PATIENT_CLAIM',
] as const;
export type PatientLinkSource = (typeof PATIENT_LINK_SOURCES)[number];

/**
 * Links a patient account to a clinic-owned `customers` row (spec 022, data-model.md §3). The
 * tenant is always copied from the customer row, never from input. Every patient read of clinic
 * data resolves through a live link of the requesting patient.
 *
 * `patient_id` / `dependent_id` are plain columns (FKs in the database), not TypeORM relations:
 * the Patient entity stays relation-free (patient-isolation.spec.ts).
 */
@Entity('patient_customer_links')
@Index('UQ_patient_customer_links_live', ['patient_id', 'customer'], {
  unique: true,
  where: '"revoked_at" IS NULL',
})
@Index('IDX_patient_customer_links_customer', ['customer'])
@Index('IDX_patient_customer_links_patient_rel', ['patient_id', 'relationship'])
@Index('IDX_patient_customer_links_tenant', ['tenant'])
export class PatientCustomerLink {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  patient_id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenantId' })
  tenant!: Tenant;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @ManyToOne(() => Customer, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'customerId' })
  customer!: Customer;

  @Column({ type: 'uuid' })
  customerId!: string;

  @Column({ type: 'uuid', nullable: true })
  dependent_id?: string | null;

  @Column({ type: 'varchar', length: 24 })
  relationship!: PatientLinkRelationship;

  @Column({ type: 'varchar', length: 24 })
  link_source!: PatientLinkSource;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  verified_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  revoked_at?: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
