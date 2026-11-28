import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Versioned terminology (data-model A2). Platform-level: no tenant. One row per (uri, version).
 */
@Index('UQ_nphies_code_systems_uri_version', ['uri', 'version'], {
  unique: true,
})
@Entity('nphies_code_systems')
export class NphiesCodeSystem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 255, name: 'uri' })
  uri!: string;

  @Column({ type: 'varchar', length: 64, name: 'version' })
  version!: string;

  @Column({ type: 'varchar', length: 255, name: 'title', nullable: true })
  title!: string | null;

  @Column({ type: 'timestamptz', name: 'imported_at', default: () => 'now()' })
  importedAt!: Date;

  /** SHA-256 of the official source file the version was loaded from. */
  @Column({ type: 'char', length: 64, name: 'source_hash', nullable: true })
  sourceHash!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
