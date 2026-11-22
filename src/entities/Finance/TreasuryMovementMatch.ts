import {
  Column,
  Entity,
  Index,
  JoinColumn,
  OneToOne,
  PrimaryColumn,
} from 'typeorm';

import { TreasuryMovement } from './TreasuryMovement';

/**
 * The match of a movement to a bank-statement line (or `settlement:{id}`). One
 * row per movement; unmatching sets `unmatched_at` and keeps the row (history),
 * and a re-match reuses it. Matching needs `treasury.manage`.
 */
@Index('IDX_treasury_matches_tenant', ['tenantId', 'unmatchedAt'])
@Entity('treasury_movement_matches')
export class TreasuryMovementMatch {
  @PrimaryColumn('uuid', { name: 'movementId' })
  movementId!: string;

  @OneToOne(() => TreasuryMovement, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'movementId',
    foreignKeyConstraintName: 'FK_treasury_movement_matches_movement',
  })
  movement!: TreasuryMovement;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'varchar', length: 120, name: 'statement_ref' })
  statementRef!: string;

  @Column({ type: 'uuid', name: 'matched_by_user_id', nullable: true })
  matchedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'matched_at', default: () => 'now()' })
  matchedAt!: Date;

  @Column({ type: 'timestamptz', name: 'unmatched_at', nullable: true })
  unmatchedAt!: Date | null;

  @Column({ type: 'uuid', name: 'unmatched_by_user_id', nullable: true })
  unmatchedByUserId!: string | null;
}
