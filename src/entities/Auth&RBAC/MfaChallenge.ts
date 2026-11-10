import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';

import { User } from './User';

/**
 * One issued MFA challenge (F-38). The signed challenge token carries `jti`; this row is
 * the server-side truth: it can be consumed once, expires, and counts failed attempts
 * atomically. Mirrors migration 1730170000000.
 */
@Entity('mfa_challenges')
export class MfaChallenge {
  @PrimaryColumn({ type: 'uuid' })
  jti!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user!: User;

  @Index()
  @Column({ type: 'uuid', name: 'user_id' })
  user_id!: string;

  @Column({ type: 'varchar', length: 16 })
  purpose!: string;

  @Column({ type: 'int', default: 0 })
  failed_attempts!: number;

  @Index()
  @Column({ type: 'timestamptz' })
  expires_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  consumed_at!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
