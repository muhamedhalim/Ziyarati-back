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
import { NphiesCode } from './NphiesCode';

/**
 * A diagnosis of a claim snapshot (data-model D3). The code must come from an imported ICD-10-AM list.
 */
@Index('UQ_nphies_claim_diagnoses_sequence', ['claimId', 'sequence'], {
  unique: true,
})
@Entity('nphies_claim_diagnoses')
export class NphiesClaimDiagnosis {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'claim_id' })
  claimId!: string;

  @Column({ type: 'int', name: 'sequence' })
  sequence!: number;

  @Column({ type: 'uuid', name: 'code_id' })
  codeId!: string;

  /** PENDING MISS-02. */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'diagnosis_type',
    nullable: true,
  })
  diagnosisType!: string | null;

  /** Not applicable to outpatient claims. */
  @Column({ type: 'varchar', length: 64, name: 'on_admission', nullable: true })
  onAdmission!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_claim_diagnoses_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesClaim, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'claim_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_claim_diagnoses_claim',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_claim_diagnoses_claim',
    },
  ])
  claim!: NphiesClaim;

  @ManyToOne(() => NphiesCode, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'code_id',
    foreignKeyConstraintName: 'FK_nphies_claim_diagnoses_code',
  })
  code!: NphiesCode;
}
