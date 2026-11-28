import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';

export type TransactionOperation =
  | 'NEW_CLAIM'
  | 'FOLLOW_UP_CLAIM'
  | 'RESTATEMENT'
  | 'CANCEL'
  | 'CORRECTION'
  | 'STATUS_CHECK'
  | 'FOCUSED_POLL';

export interface TransactionSubject {
  environment: 'simulated' | 'oba' | 'production';
  /** A new claim is scoped by appointment and claim type. */
  appointmentId?: string | null;
  claimType?: string | null;
  claimId?: string | null;
  authorizationId?: string | null;
}

/** Message states in which the outcome is not settled (R-32). */
export const UNSETTLED_MESSAGE_STATES = [
  'READY',
  'SENDING',
  'OUTCOME_UNKNOWN',
  'STALLED',
] as const;
/** Business states of a claim or authorization that are not settled while a message may still be in flight. */
const UNSETTLED_BUSINESS_STATES = [
  'READY',
  'SUBMITTED',
  'OUTCOME_UNKNOWN',
  'STALLED',
] as const;

/**
 * Server-side preconditions for every NPHIES transaction that creates or changes a financial subject
 * (spec 020, task T080; R-32, XCIX). The UI rule is not the only guard: every refused path returns 409 and creates
 * NO message. A status check and a focused poll stay allowed in unknown states, because they only ask.
 * Every query is scoped by `"tenantId"`.
 */
@Injectable()
export class NphiesTransactionPreconditions {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async assertAllowed(
    tenantId: string,
    op: TransactionOperation,
    s: TransactionSubject,
  ): Promise<void> {
    if (op === 'STATUS_CHECK' || op === 'FOCUSED_POLL') return;

    if (op === 'CORRECTION' && s.environment !== 'simulated') {
      throw this.refuse(
        'A correction after an error is not allowed until NPHIES confirms the rules (T136).',
      );
    }

    for (const id of [s.claimId, s.authorizationId]) {
      if (id && !isUuid(id))
        throw this.refuse(
          'The referenced claim or authorization was not found.',
        );
    }

    if (await this.unsettled(tenantId, s)) {
      throw this.refuse(
        'The previous transaction for this subject has not settled yet.',
      );
    }

    if (op === 'FOLLOW_UP_CLAIM') {
      if (!s.claimId)
        throw this.refuse('A follow-up needs the claim it follows.');
      const [row] = await this.dataSource.query(
        `SELECT c.status,
                (SELECT a.processing_outcome FROM nphies_adjudications a
                  WHERE a."tenantId" = c."tenantId" AND a.subject_type = 'CLAIM' AND a.subject_id = c.id
                  ORDER BY a.received_at DESC LIMIT 1) AS outcome
           FROM nphies_claims c WHERE c.id = $1 AND c."tenantId" = $2`,
        [s.claimId, tenantId],
      );
      if (!row || row.status !== 'ADJUDICATED' || row.outcome !== 'complete') {
        throw this.refuse(
          'A follow-up needs an ADJUDICATED claim whose processing outcome is complete.',
        );
      }
    }

    if (op === 'RESTATEMENT') {
      if (!s.authorizationId)
        throw this.refuse('A restatement needs the authorization it restates.');
      const [row] = await this.dataSource.query(
        `SELECT status FROM nphies_authorizations WHERE id = $1 AND "tenantId" = $2`,
        [s.authorizationId, tenantId],
      );
      if (!row || row.status !== 'ADJUDICATED') {
        throw this.refuse('A restatement needs an ADJUDICATED authorization.');
      }
    }

    if (op === 'CANCEL') {
      const target = s.claimId
        ? 'nphies_claims'
        : s.authorizationId
          ? 'nphies_authorizations'
          : null;
      const id = s.claimId ?? s.authorizationId;
      if (!target || !id)
        throw this.refuse(
          'A cancellation needs the claim or authorization to cancel.',
        );
      const [row] = await this.dataSource.query(
        `SELECT status FROM ${target} WHERE id = $1 AND "tenantId" = $2`,
        [id, tenantId],
      );
      if (
        !row ||
        !['ADJUDICATED', 'PENDING_AT_PAYER', 'PARTIALLY_PROCESSED'].includes(
          row.status,
        )
      ) {
        throw this.refuse(
          'Only a processed or pending subject can be cancelled.',
        );
      }
    }
  }

  /** True when the subject, or any of its messages, is not settled. */
  private async unsettled(
    tenantId: string,
    s: TransactionSubject,
  ): Promise<boolean> {
    const biz = UNSETTLED_BUSINESS_STATES as readonly string[];
    const msg = UNSETTLED_MESSAGE_STATES as readonly string[];

    if (s.claimId || (s.appointmentId && s.claimType)) {
      const rows = await this.dataSource.query(
        `SELECT 1 FROM nphies_claims c
           LEFT JOIN nphies_messages m ON m.id = c.outbound_message_id AND m."tenantId" = c."tenantId"
          WHERE c."tenantId" = $1
            AND (c.id = $2 OR (c.appointment_id = $3 AND c.claim_type = $4))
            AND (c.status = ANY($5) OR m.state = ANY($6))
          LIMIT 1`,
        [
          tenantId,
          s.claimId ?? null,
          s.appointmentId ?? null,
          s.claimType ?? null,
          biz,
          msg,
        ],
      );
      if (rows.length > 0) return true;
    }
    if (s.authorizationId) {
      const rows = await this.dataSource.query(
        `SELECT 1 FROM nphies_authorizations a
           LEFT JOIN nphies_messages m ON m.id = a.outbound_message_id AND m."tenantId" = a."tenantId"
          WHERE a."tenantId" = $1
            AND (a.id = $2 OR a.root_authorization_id = (SELECT COALESCE(root_authorization_id, id) FROM nphies_authorizations WHERE id = $2 AND "tenantId" = $1))
            AND (a.status = ANY($3) OR m.state = ANY($4))
          LIMIT 1`,
        [tenantId, s.authorizationId, biz, msg],
      );
      if (rows.length > 0) return true;
    }
    return false;
  }

  private refuse(message: string) {
    return nphiesError(
      ErrorCode.CONFLICT,
      NPHIES_REASON.SUBJECT_NOT_SETTLED,
      message,
      {},
      HttpStatus.CONFLICT,
    );
  }
}
