import {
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
import { NphiesCode } from './NphiesCode';

/**
 * Practitioner identity for NPHIES (data-model B4). Refers to the StaffProfile by id only.
 */
@Index(
  'UQ_nphies_practitioner_identities_staff',
  ['tenantId', 'staffProfileId'],
  { unique: true },
)
@Entity('nphies_practitioner_identities')
export class NphiesPractitionerIdentity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  /** The existing StaffProfile id. No foreign key, by design. */
  @Column({ type: 'uuid', name: 'staff_profile_id' })
  staffProfileId!: string;

  /** PENDING OQ-PRV-03. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'practitioner_licence_system',
    nullable: true,
  })
  practitionerLicenceSystem!: string | null;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'practitioner_licence_value',
    nullable: true,
  })
  practitionerLicenceValue!: string | null;

  /** Goes to careTeam.qualification (V2.7 section 3.5). Code system PENDING OQ-PRV-03. */
  @Column({ type: 'uuid', name: 'specialty_code_id', nullable: true })
  specialtyCodeId!: string | null;

  /** OD-07: a reference only, never set by an upload alone. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'registration_evidence_ref',
    nullable: true,
  })
  registrationEvidenceRef!: string | null;

  @Column({
    type: 'uuid',
    name: 'registration_reviewed_by_user_id',
    nullable: true,
  })
  registrationReviewedByUserId!: string | null;

  @Column({
    type: 'timestamptz',
    name: 'registration_reviewed_at',
    nullable: true,
  })
  registrationReviewedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_practitioner_identities_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesCode, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'specialty_code_id',
    foreignKeyConstraintName:
      'FK_nphies_practitioner_identities_specialty_code',
  })
  specialtyCode?: NphiesCode | null;
}
