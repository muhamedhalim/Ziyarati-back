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
import { NphiesClaim } from './NphiesClaim';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * Supporting information of a claim snapshot (data-model D3). The category list is PENDING MISS-02 (V2.7 section 6.3.11).
 */
@Index('UQ_nphies_supporting_info_sequence', ['claimId', 'sequence'], {
  unique: true,
})
@Entity('nphies_supporting_info')
export class NphiesSupportingInfo {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'claim_id' })
  claimId!: string;

  @Column({ type: 'int', name: 'sequence' })
  sequence!: number;

  @Column({ type: 'varchar', length: 120, name: 'category_code' })
  categoryCode!: string;

  @Column({ type: 'text', name: 'value_text', nullable: true })
  valueText!: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 4,
    name: 'value_number',
    nullable: true,
    transformer: decimalTransformer,
  })
  valueNumber!: number | null;

  @Column({ type: 'date', name: 'value_date', nullable: true })
  valueDate!: string | null;

  /** The existing storage seam. No foreign key, by design. */
  @Column({ type: 'uuid', name: 'attachment_file_id', nullable: true })
  attachmentFileId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_supporting_info_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesClaim, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'claim_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_supporting_info_claim',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_supporting_info_claim',
    },
  ])
  claim!: NphiesClaim;
}
