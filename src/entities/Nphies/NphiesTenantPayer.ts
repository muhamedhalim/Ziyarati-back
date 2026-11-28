import {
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
import { NphiesProviderProfile } from './NphiesProviderProfile';
import { NphiesPayer } from './NphiesPayer';

/**
 * A payer this tenant transacts with (data-model B3). The clinic owns the contracts.
 */
@Index(
  'UQ_nphies_tenant_payers_profile_payer',
  ['providerProfileId', 'payerId'],
  { unique: true },
)
@Entity('nphies_tenant_payers')
export class NphiesTenantPayer {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  isActive!: boolean;

  /** Free text. No documents are stored. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'contract_reference',
    nullable: true,
  })
  contractReference!: string | null;

  @Column({
    type: 'timestamptz',
    name: 'code_mapping_validated_at',
    nullable: true,
  })
  codeMappingValidatedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_tenant_payers_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesProviderProfile, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'provider_profile_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_tenant_payers_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_tenant_payers_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_tenant_payers_payer',
  })
  payer!: NphiesPayer;
}
