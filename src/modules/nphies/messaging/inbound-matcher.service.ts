import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesQuarantine } from '../../../entities/Nphies/NphiesQuarantine';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { returnedRows } from './nphies-ledger.service';

/**
 * Matches an inbound response to the stored outbound message (spec 020, task T085; research R-09).
 * Payload identifiers are never trusted: a match is found first by `response.identifier`
 * (the MessageHeader.id of an outbound message of THIS tenant and profile), then by the focal business identifier.
 * Zero or several matches go to quarantine and change NO state.
 */
export type MatchResult =
  | {
      kind: 'MATCHED';
      messageId: string;
      via: 'RESPONSE_IDENTIFIER' | 'FOCAL_IDENTIFIER';
    }
  | { kind: 'NO_MATCH' }
  | { kind: 'MULTI_MATCH'; count: number };

export interface MatchInput {
  tenantId: string;
  providerProfileId: string;
  environment: string;
  /** `MessageHeader.response.identifier` of the inbound message. */
  responseIdentifier: string | null;
  focalIdentifierSystem?: string | null;
  focalIdentifierValue?: string | null;
}

@Injectable()
export class NphiesInboundMatcherService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async match(i: MatchInput): Promise<MatchResult> {
    if (i.responseIdentifier) {
      const rows: Array<{ id: string }> = await this.dataSource
        .query(
          `SELECT id FROM nphies_messages
          WHERE "tenantId" = $1 AND provider_profile_id = $2 AND environment = $3
            AND direction = 'OUTBOUND' AND message_header_id::text = $4`,
          [
            i.tenantId,
            i.providerProfileId,
            i.environment,
            i.responseIdentifier,
          ],
        )
        .catch(() => []);
      if (rows.length === 1)
        return {
          kind: 'MATCHED',
          messageId: rows[0].id,
          via: 'RESPONSE_IDENTIFIER',
        };
      if (rows.length > 1) return { kind: 'MULTI_MATCH', count: rows.length };
    }
    if (i.focalIdentifierSystem && i.focalIdentifierValue) {
      const rows: Array<{ id: string }> = await this.dataSource.query(
        `SELECT id FROM nphies_messages
          WHERE "tenantId" = $1 AND provider_profile_id = $2 AND environment = $3
            AND direction = 'OUTBOUND'
            AND focal_identifier_system = $4 AND focal_identifier_value = $5`,
        [
          i.tenantId,
          i.providerProfileId,
          i.environment,
          i.focalIdentifierSystem,
          i.focalIdentifierValue,
        ],
      );
      if (rows.length === 1)
        return {
          kind: 'MATCHED',
          messageId: rows[0].id,
          via: 'FOCAL_IDENTIFIER',
        };
      if (rows.length > 1) return { kind: 'MULTI_MATCH', count: rows.length };
    }
    return { kind: 'NO_MATCH' };
  }
}

@Injectable()
export class NphiesQuarantineService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Records an unmatched or invalid inbound message. Changes no message or business state. */
  async quarantine(
    tenantId: string,
    providerProfileId: string,
    inboundEvidenceId: string,
    reason:
      | 'NO_MATCH'
      | 'MULTI_MATCH'
      | 'UNKNOWN_REFERENCE'
      | 'PROFILE_INVALID',
    sanitizedSummary: string | null,
  ): Promise<NphiesQuarantine> {
    return this.dataSource.getRepository(NphiesQuarantine).save(
      this.dataSource.getRepository(NphiesQuarantine).create({
        tenantId,
        providerProfileId,
        inboundEvidenceId,
        reason,
        // a coded summary only, never payload content
        sanitizedSummary: sanitizedSummary
          ? sanitizedSummary.slice(0, 500)
          : null,
        status: 'OPEN',
      }),
    );
  }

  /**
   * The review queue (T173): reason, age and the coded summary. NO payload, no evidence id, no identifier of the
   * unmatched message. Tenant scoped by the caller's context id, never by input.
   */
  async list(
    tenantId: string,
    status: 'OPEN' | 'RESOLVED' | 'DISCARDED' = 'OPEN',
    now: Date = new Date(),
  ): Promise<QuarantineView[]> {
    const rows = await this.dataSource.getRepository(NphiesQuarantine).find({
      where: { tenantId, status },
      order: { createdAt: 'ASC' },
      take: 200,
    });
    return rows.map((r) => toQuarantineView(r, now));
  }

  /**
   * Closes one OPEN item as RESOLVED (reviewed, nothing further) or DISCARDED. It changes the quarantine row ONLY: it never
   * applies the held message, never touches a message or a business record, and is a compare-and-set scoped by tenant, so
   * a foreign or unknown id is a 404 and a second resolve is a 409.
   */
  async resolve(
    tenantId: string,
    id: string,
    resolution: 'RESOLVED' | 'DISCARDED',
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<QuarantineView> {
    const notFound = () =>
      nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.QUARANTINE_NOT_FOUND,
        'Quarantined item not found.',
      );
    if (!isUuid(id)) throw notFound();
    const updated = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `UPDATE nphies_quarantine
            SET status = $3, resolved_by_user_id = $4, resolved_at = $5, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status = 'OPEN'
          RETURNING id`,
        [id, tenantId, resolution, actorUserId, now],
      ),
    )[0];
    const row = await this.dataSource
      .getRepository(NphiesQuarantine)
      .findOne({ where: { id, tenantId } });
    if (!row) throw notFound();
    if (!updated) {
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.QUARANTINE_STATE,
        'This item is already closed.',
      );
    }
    return toQuarantineView(row, now);
  }
}

export interface QuarantineView {
  id: string;
  providerProfileId: string;
  reason: string;
  sanitizedSummary: string | null;
  status: string;
  createdAt: Date;
  ageSeconds: number;
  resolvedAt: Date | null;
}

function toQuarantineView(r: NphiesQuarantine, now: Date): QuarantineView {
  return {
    id: r.id,
    providerProfileId: r.providerProfileId,
    reason: r.reason,
    sanitizedSummary: r.sanitizedSummary,
    status: r.status,
    createdAt: r.createdAt,
    ageSeconds: Math.max(
      0,
      Math.floor((now.getTime() - r.createdAt.getTime()) / 1000),
    ),
    resolvedAt: r.resolvedAt,
  };
}
