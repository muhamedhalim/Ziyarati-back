import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';

export const DEPENDENT_RELATIONSHIPS = [
  'SON',
  'DAUGHTER',
  'SPOUSE',
  'FATHER',
  'MOTHER',
  'BROTHER',
  'SISTER',
  'OTHER',
] as const;
export type DependentRelationship = (typeof DEPENDENT_RELATIONSHIPS)[number];

/**
 * A family member a patient books for (spec 022, data-model.md §4). Patient-side data with no
 * tenant: it becomes a clinic `customers` row only when booked at that clinic. The national id is
 * a FieldEncryptionService envelope plus a blind index; residency (citizen / resident / visitor)
 * is derived from `national_id_type`, never stored. Behaviour: `DependentsService` (T052).
 */
@Entity('patient_dependents')
export class PatientDependent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  patient_id!: string;

  @Column({ type: 'varchar', length: 200 })
  full_name!: string;

  @Column({ type: 'date', nullable: true })
  date_of_birth?: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  gender?: string | null;

  /** Encrypted on write by the field cipher (like `customers.national_id`); never returned unmasked. */
  @Column({
    type: 'text',
    nullable: true,
    transformer: encryptedFieldTransformer,
  })
  national_id?: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  national_id_type?: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  national_id_bidx?: string | null;

  @Column({ type: 'char', length: 2, nullable: true })
  nationality_code?: string | null;

  @Column({ type: 'varchar', length: 16 })
  relationship!: DependentRelationship;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;

  @DeleteDateColumn({ type: 'timestamptz' })
  deleted_at?: Date | null;
}
