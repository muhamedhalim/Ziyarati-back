import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * Wrapped data-encryption key for field-level encryption (audit F-20). The key material is never
 * stored in the clear: `wrapped_key` is the KMS-wrapped (or, in development, locally wrapped)
 * blob. Exactly one ACTIVE row per purpose (partial unique index). Mirrors migration
 * 1730170200000. Platform-level: carries no tenant data.
 */
@Entity('data_encryption_keys')
export class DataEncryptionKey {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'varchar', length: 40 })
  purpose!: string;

  @Column({ type: 'text' })
  wrapped_key!: string;

  /** KMS key ARN/id that wrapped it, or `local`. */
  @Column({ type: 'varchar', length: 255 })
  kek_id!: string;

  @Column({ type: 'varchar', length: 12 })
  status!: 'ACTIVE' | 'RETIRED';

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  retired_at!: Date | null;
}
