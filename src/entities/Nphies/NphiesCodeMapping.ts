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

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesCode } from './NphiesCode';

/**
 * Maps one of the tenant's services to an imported NPHIES code (data-model B5). Refers to the service by id only.
 */
@Index(
  'UQ_nphies_code_mappings_service_type_code',
  ['tenantId', 'serviceId', 'claimType', 'codeId'],
  { unique: true },
)
// IDX_nphies_code_mappings_service retired (audit R-09g, migration 1730192500000):
// prefix of the unique above.
@Check(
  'CHK_nphies_code_mappings_claim_type',
  "\"claim_type\" IN ('PROFESSIONAL','DENTAL','VISION')",
)
@Entity('nphies_code_mappings')
export class NphiesCodeMapping {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  /** The existing service id. No foreign key, by design. */
  @Column({ type: 'uuid', name: 'service_id' })
  serviceId!: string;

  /** Only a code present in an imported list can be mapped. */
  @Column({ type: 'uuid', name: 'code_id' })
  codeId!: string;

  /** Internal value. The NPHIES type code literal is PENDING OQ-TRM-03. */
  @Column({ type: 'varchar', length: 16, name: 'claim_type' })
  claimType!: string;

  /** Internal second coding per OQ-TRM-02. */
  @Column({
    type: 'varchar',
    length: 120,
    name: 'internal_code',
    nullable: true,
  })
  internalCode!: string | null;

  @Column({ type: 'date', name: 'valid_from', nullable: true })
  validFrom!: string | null;

  @Column({ type: 'date', name: 'valid_to', nullable: true })
  validTo!: string | null;

  @Column({
    type: 'uuid',
    array: true,
    name: 'validated_with_payer_ids',
    default: () => "'{}'",
  })
  validatedWithPayerIds!: string[];

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_code_mappings_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesCode, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'code_id',
    foreignKeyConstraintName: 'FK_nphies_code_mappings_code',
  })
  code!: NphiesCode;
}
