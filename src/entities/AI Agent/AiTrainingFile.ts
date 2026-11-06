import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

import { AiAgent } from './AiAgent';
import { Tenant } from '../SaaS-Core/Tenant';

/**
 * A clinic KNOWLEDGE SOURCE. Despite the historical table name this row is the
 * single source record for all three ways a clinic owner adds knowledge:
 *  - an uploaded file (`file_type` TXT / MD / PDF / DOCX, original bytes in
 *    private object storage under `file_url`),
 *  - manual text (`file_type` TEXT, body in `source_text`, `file_name` = title),
 *  - the clinic knowledge template (`file_type` TEMPLATE, answers JSON in
 *    `source_text`; at most one per tenant).
 * Its chunks are `ai_knowledge_bases` rows with `source_id` = this id, and
 * their vectors live in the `ai_kb_embeddings` sidecar.
 */
@Entity('ai_training_files')
@Index('UQ_ai_training_files_tenant_template', ['tenant'], {
  unique: true,
  where: `"file_type" = 'TEMPLATE'`,
})
export class AiTrainingFile {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @ManyToOne(() => AiAgent, { nullable: true })
  agent?: AiAgent;

  @Column({ length: 255 })
  file_name!: string;

  @Column({ type: 'text' })
  file_url!: string;

  @Column({ length: 20, nullable: true })
  file_type?: string;

  /** Bytes — client-supplied on metadata registration, real multer-reported length on direct upload. */
  @Column({ type: 'bigint', nullable: true })
  file_size?: number;

  @Column({ length: 20, default: 'PENDING' })
  status!: string;

  @Column({ length: 60, nullable: true })
  error_code?: string;

  @Column({ type: 'int', default: 0 })
  attempts!: number;

  @Column({ type: 'int', default: 0 })
  chunk_count!: number;

  @Column({ length: 64, nullable: true })
  content_hash?: string;

  @Column({ type: 'timestamptz', nullable: true })
  processing_started_at?: Date;

  @Column({ type: 'timestamptz', nullable: true })
  indexed_at?: Date;

  /**
   * Inline source body (TEXT / TEMPLATE), ENCRYPTED at rest via
   * `KnowledgeContentCipher`. `select: false` keeps the ciphertext out of every
   * list/detail response; it is loaded explicitly only where it is decrypted.
   */
  @Column({ type: 'text', nullable: true, select: false })
  source_text?: string | null;

  /** Lines dropped at ingest because they addressed the AI (see knowledge-sanitizer). */
  @Column({ type: 'int', default: 0 })
  removed_lines!: number;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
