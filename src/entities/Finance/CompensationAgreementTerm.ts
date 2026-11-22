import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { CompensationAgreement } from './CompensationAgreement';

export const COMPENSATION_TERM_SCOPES = ['DEFAULT', 'SERVICE'] as const;
export type CompensationTermScope = (typeof COMPENSATION_TERM_SCOPES)[number];
export const COMPENSATION_TERM_KINDS = ['PERCENT', 'FIXED_PER_LINE'] as const;
export type CompensationTermKind = (typeof COMPENSATION_TERM_KINDS)[number];

/**
 * One rule of an agreement version (spec 018, data-model §2.5, FR-020a):
 * the doctor's DEFAULT rule, or an override for one service. PERCENT is 0–100 and
 * applies to the line's value after discount; FIXED_PER_LINE pays its amount once
 * per service line. APPEND-ONLY. The unique index
 * `UQ_compensation_terms_scope` (one DEFAULT and one term per service per version)
 * is an expression index created by the migration.
 */
@Index('IDX_compensation_terms_agreement', ['tenantId', 'agreementId'])
@Check(
  'CHK_compensation_terms_scope',
  `("scope" = 'DEFAULT' AND "serviceId" IS NULL) OR ("scope" = 'SERVICE' AND "serviceId" IS NOT NULL)`,
)
@Check('CHK_compensation_terms_kind', `"kind" IN ('PERCENT','FIXED_PER_LINE')`)
@Check(
  'CHK_compensation_terms_value',
  `"value" >= 0 AND ("kind" <> 'PERCENT' OR "value" <= 100)`,
)
@Entity('compensation_agreement_terms')
export class CompensationAgreementTerm {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_compensation_terms_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'agreementId' })
  agreementId!: string;

  @ManyToOne(() => CompensationAgreement, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({
    name: 'agreementId',
    foreignKeyConstraintName: 'FK_compensation_terms_agreement',
  })
  agreement!: CompensationAgreement;

  @Column({ type: 'varchar', length: 8 })
  scope!: CompensationTermScope;

  @Column({ type: 'uuid', name: 'serviceId', nullable: true })
  serviceId!: string | null;

  @Column({ type: 'varchar', length: 14 })
  kind!: CompensationTermKind;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  value!: number;
}
