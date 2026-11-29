import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { PollService } from './poll.service';

type Json = Record<string, any>;

export const NPHIES_STALLED_AUDIT = {
  NOTE: 'nphies.stalled.note',
  FOCUSED_POLL: 'nphies.stalled.focused-poll',
} as const;

export interface StalledItem {
  aboutType: 'CLAIM' | 'AUTHORIZATION';
  id: string;
  /** Seconds since the message was created. */
  ageSeconds: number;
  /** Send attempts recorded on the message. */
  attempts: number;
  businessStatus: string;
}

/**
 * STALLED handling (spec 020, task T150; R-32, XCIX; TXN-CHK039, PRD-CHK013).
 *
 * The business status of a claim or authorization MIRRORS a STALLED message (the derived status, never a second source of
 * truth). Operators (`nphies.settings.manage`) see each item with its age and attempt count. It leaves STALLED ONLY through a
 * parsed response: a status check (claims, `POST /nphies/claims/:id/status-check`) or a focused poll (claims and
 * authorizations), whose answer is recorded by content as a new adjudication (T149, `authorization-status.ts`). An operator
 * NOTE is an audit entry and nothing else: it sets no outcome, changes no state, and nothing is regenerated.
 */
@Injectable()
export class StalledResolutionService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly polls: PollService,
    private readonly audit: ActivityAuditService,
  ) {}

  async list(tenantId: string, now: Date = new Date()): Promise<StalledItem[]> {
    const out: StalledItem[] = [];
    for (const [type, table] of [
      ['CLAIM', 'nphies_claims'],
      ['AUTHORIZATION', 'nphies_authorizations'],
    ] as const) {
      const rows: Json[] = await this.dataSource.query(
        `SELECT s.id, s.status, m.created_at, m.attempt_count
           FROM ${table} s
           JOIN nphies_messages m ON m.id = s.outbound_message_id AND m."tenantId" = s."tenantId"
          WHERE s."tenantId" = $1 AND m.state = 'STALLED'
            AND NOT EXISTS (SELECT 1 FROM nphies_adjudications a
                             WHERE a."tenantId" = s."tenantId" AND a.subject_type = $2 AND a.subject_id = s.id)
          ORDER BY m.created_at`,
        [tenantId, type],
      );
      for (const r of rows) {
        out.push({
          aboutType: type,
          id: r.id,
          ageSeconds: Math.max(
            0,
            Math.floor(
              (now.getTime() - new Date(r.created_at).getTime()) / 1000,
            ),
          ),
          attempts: Number(r.attempt_count),
          businessStatus: r.status,
        });
      }
    }
    return out;
  }

  /** Queues a focused poll for the subject. The answer arrives through the inbound dispatcher, by content. */
  async focusedPoll(
    tenantId: string,
    actorUserId: string | null,
    aboutType: 'CLAIM' | 'AUTHORIZATION',
    id: string,
  ): Promise<{ queued: boolean }> {
    const s = await this.subject(tenantId, aboutType, id);
    const queued = await this.polls.enqueueFocused(
      tenantId,
      s.provider_profile_id,
      { system: s.identifier_system, value: s.identifier_value },
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_STALLED_AUDIT.FOCUSED_POLL,
      entityType: aboutType === 'CLAIM' ? 'NphiesClaim' : 'NphiesAuthorization',
      entityId: id,
      actorUserId,
      after: { queued: queued > 0 },
    });
    return { queued: queued > 0 };
  }

  /** An operator note: audited, and NOTHING else. It never sets an outcome. */
  async addNote(
    tenantId: string,
    actorUserId: string | null,
    aboutType: 'CLAIM' | 'AUTHORIZATION',
    id: string,
    note: string,
  ): Promise<void> {
    await this.subject(tenantId, aboutType, id);
    await this.audit.record({
      tenantId,
      action: NPHIES_STALLED_AUDIT.NOTE,
      entityType: aboutType === 'CLAIM' ? 'NphiesClaim' : 'NphiesAuthorization',
      entityId: id,
      actorUserId,
      after: { noteLength: Math.min(note.length, 1000) },
    });
  }

  private async subject(
    tenantId: string,
    type: 'CLAIM' | 'AUTHORIZATION',
    id: string,
  ): Promise<Json> {
    const table = type === 'CLAIM' ? 'nphies_claims' : 'nphies_authorizations';
    const [row] = isUuid(id)
      ? await this.dataSource.query(
          `SELECT id, provider_profile_id, identifier_system, identifier_value FROM ${table} WHERE id = $1 AND "tenantId" = $2`,
          [id, tenantId],
        )
      : [];
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        type === 'CLAIM'
          ? NPHIES_REASON.CLAIM_NOT_FOUND
          : NPHIES_REASON.AUTHORIZATION_NOT_FOUND,
        'Not found.',
        {},
        HttpStatus.NOT_FOUND,
      );
    }
    return row;
  }
}
