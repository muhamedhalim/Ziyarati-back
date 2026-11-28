import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { NphiesCodeSystem } from './NphiesCodeSystem';

/**
 * One code of a code system version (data-model A2). Platform-level: no tenant.
 */
@Index('UQ_nphies_codes_system_code', ['codeSystemId', 'code'], {
  unique: true,
})
@Entity('nphies_codes')
export class NphiesCode {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'code_system_id' })
  codeSystemId!: string;

  @Column({ type: 'varchar', length: 120, name: 'code' })
  code!: string;

  @Column({ type: 'text', name: 'display_en', nullable: true })
  displayEn!: string | null;

  @Column({ type: 'text', name: 'display_ar', nullable: true })
  displayAr!: string | null;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  isActive!: boolean;

  @Column({ type: 'date', name: 'valid_from', nullable: true })
  validFrom!: string | null;

  @Column({ type: 'date', name: 'valid_to', nullable: true })
  validTo!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => NphiesCodeSystem, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'code_system_id',
    foreignKeyConstraintName: 'FK_nphies_codes_code_system',
  })
  codeSystem!: NphiesCodeSystem;
}
