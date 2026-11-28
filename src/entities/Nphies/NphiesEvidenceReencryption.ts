import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesExchangeEvidence } from './NphiesExchangeEvidence';

/**
 * A verified envelope-encrypted second copy of one legacy (`enc:v1:`) evidence body. Append-only by trigger. The
 * original evidence row is never changed; readers prefer this copy so the old key can be retired once every legacy
 * row has one (spec 020, Phase 2 close-out, decision 1).
 */
@Index('UQ_nphies_evidence_reencryptions_evidence', ['evidenceId'], {
  unique: true,
})
@Check('CHK_nphies_evidence_reencryptions_enc', `"body_enc" LIKE 'enc:ev1:%'`)
@Check(
  'CHK_nphies_evidence_reencryptions_sha256',
  `"sha256" ~ '^[0-9a-f]{64}$'`,
)
@Entity('nphies_evidence_reencryptions')
export class NphiesEvidenceReencryption {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'evidence_id' })
  evidenceId!: string;

  /** `enc:ev1:<dekId>:<iv>:<tag>:<ct>` of the same exact bytes the legacy row holds. */
  @Column({ type: 'text', name: 'body_enc' })
  bodyEnc!: string;

  @Column({ type: 'char', length: 64, name: 'sha256' })
  sha256!: string;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_evidence_reencryptions_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesExchangeEvidence, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'evidence_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_evidence_reencryptions_evidence',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_evidence_reencryptions_evidence',
    },
  ])
  evidence!: NphiesExchangeEvidence;
}
