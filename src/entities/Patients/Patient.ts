import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  Index,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
} from 'typeorm';

import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';

export const PATIENT_STATUSES = ['ACTIVE', 'DEACTIVATED'] as const;
export type PatientStatus = (typeof PATIENT_STATUSES)[number];

/**
 * ZiyaraBooking patient account (spec 022, data-model.md §1) — phone-first, no password.
 *
 * Deliberately standalone: NO tenant relation, NO roles/permissions. Patients live in their own
 * table and never participate in the RBAC / multi-tenant model — which is exactly why they can
 * never leak into `buildAuthenticatedUser` (that query only touches `users`). A patient reaches
 * clinic data only through `patient_customer_links`, whose tenant always comes from the clinic's
 * own customer row.
 *
 * One live account per E.164 number (`UQ_patients_phone_e164_live`). `email` is optional and is
 * never a sign-in method. `password_hash` is a legacy column kept nullable for migration
 * reversibility; nothing writes it.
 */
@Entity('patients')
@Index('UQ_patients_phone_e164_live', ['phone_e164'], {
  unique: true,
  where: '"phone_e164" IS NOT NULL AND "deleted_at" IS NULL',
})
export class Patient {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', nullable: true })
  email?: string | null;

  /** Legacy free-text phone column; untouched. The sign-in number is `phone_e164`. */
  @Column({ nullable: true })
  phone?: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  phone_e164?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  phone_verified_at?: Date | null;

  @Column({ type: 'varchar', nullable: true })
  password_hash?: string | null;

  @Column({ nullable: true })
  full_name?: string;

  @Column({ type: 'date', nullable: true })
  date_of_birth?: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  gender?: string | null;

  @Column({ type: 'char', length: 2, nullable: true })
  nationality_code?: string | null;

  /** FieldEncryptionService envelope; never returned unmasked (spec 022 T056 writes it). */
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

  @Column({ type: 'varchar', length: 8, nullable: true })
  preferred_locale?: string | null;

  @Column({ type: 'varchar', length: 16, default: 'ACTIVE' })
  status!: PatientStatus;

  @Column({ default: true })
  is_active!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  last_login_at?: Date;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at?: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
