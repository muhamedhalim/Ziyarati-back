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
import { NphiesMessage } from './NphiesMessage';

/**
 * The exact bytes of a message, encrypted (data-model E2). Read only through `nphies.evidence.read`; every read is audited; never logged.
 */
@Index('UQ_nphies_exchange_evidence_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index('UQ_nphies_exchange_evidence_message_kind', ['messageId', 'kind'], {
  unique: true,
})
@Check(
  'CHK_nphies_exchange_evidence_kind',
  "\"kind\" IN ('REQUEST','RESPONSE','POLLED')",
)
@Check('CHK_nphies_exchange_evidence_encrypted', '"body_enc" LIKE \'enc:v1:%\'')
@Check('CHK_nphies_exchange_evidence_sha256', '"sha256" ~ \'^[0-9a-f]{64}$\'')
@Check('CHK_nphies_exchange_evidence_length', '"byte_length" >= 0')
@Entity('nphies_exchange_evidence')
export class NphiesExchangeEvidence {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'message_id' })
  messageId!: string;

  @Column({ type: 'varchar', length: 12, name: 'kind' })
  kind!: string;

  /** ENC-CRED (enc:v1) of the gzip-compressed exact bytes. */
  @Column({ type: 'text', name: 'body_enc' })
  bodyEnc!: string;

  @Column({ type: 'int', name: 'byte_length' })
  byteLength!: number;

  @Column({ type: 'char', length: 64, name: 'sha256' })
  sha256!: string;

  @Column({ type: 'timestamptz', name: 'received_at', default: () => 'now()' })
  receivedAt!: Date;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_exchange_evidence_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesMessage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_exchange_evidence_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_exchange_evidence_message',
    },
  ])
  message!: NphiesMessage;
}
