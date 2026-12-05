import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * One patient refresh token (spec 022, data-model.md §2). `family_id` is the session id (`sid`)
 * carried by the patient access token; rotation creates a child row and marks the parent
 * `rotated_at` / `replaced_by_id`; replaying a rotated token revokes the whole family.
 *
 * `patient_id` is a plain column (FK in the database), not a TypeORM relation: the Patient entity
 * stays relation-free (patient-isolation.spec.ts).
 */
@Entity('patient_sessions')
@Index('IDX_patient_sessions_patient_revoked', ['patient_id', 'revoked_at'])
@Index('IDX_patient_sessions_family', ['family_id'])
export class PatientSession {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  patient_id!: string;

  /** SHA-256 (hex) of the opaque refresh token. The token itself is never stored. */
  @Column({ type: 'varchar', length: 128, unique: true })
  token_hash!: string;

  @Column({ type: 'uuid' })
  family_id!: string;

  @Column({ type: 'uuid', nullable: true })
  parent_id?: string | null;

  @Column({ type: 'uuid', nullable: true })
  replaced_by_id?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  rotated_at?: Date | null;

  @Column({ type: 'timestamptz' })
  expires_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  revoked_at?: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  revoke_reason?: string | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  device_info?: string | null;

  /** Keyed hash of the client address; never the address itself. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  ip_hash?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
