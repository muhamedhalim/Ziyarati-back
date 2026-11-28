import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Payer / TPA registry (data-model A1). Platform-level: no tenant. Unique per environment and licence.
 */
@Index(
  'UQ_nphies_payers_licence',
  ['environment', 'licenceSystem', 'licenceValue'],
  { unique: true },
)
@Check(
  'CHK_nphies_payers_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check('CHK_nphies_payers_kind', "\"kind\" IN ('HIC','TPA')")
@Entity('nphies_payers')
export class NphiesPayer {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  /** Licence system URI. Value PENDING OQ-PRV-01. */
  @Column({ type: 'varchar', length: 255, name: 'licence_system' })
  licenceSystem!: string;

  @Column({ type: 'varchar', length: 120, name: 'licence_value' })
  licenceValue!: string;

  @Column({ type: 'varchar', length: 255, name: 'name_en' })
  nameEn!: string;

  @Column({ type: 'varchar', length: 255, name: 'name_ar', nullable: true })
  nameAr!: string | null;

  /** HIC or TPA (V2.7 section 4.1). */
  @Column({ type: 'varchar', length: 3, name: 'kind' })
  kind!: string;

  /** A TPA acts on behalf of an HIC. */
  @Column({ type: 'uuid', name: 'parent_payer_id', nullable: true })
  parentPayerId!: string | null;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  isActive!: boolean;

  /** Provenance of the import. */
  @Column({
    type: 'varchar',
    length: 120,
    name: 'source_list_version',
    nullable: true,
  })
  sourceListVersion!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => NphiesPayer, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'parent_payer_id',
    foreignKeyConstraintName: 'FK_nphies_payers_parent_payer',
  })
  parentPayer?: NphiesPayer | null;
}
