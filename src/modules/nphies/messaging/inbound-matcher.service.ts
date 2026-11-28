import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { NphiesQuarantine } from '../../../entities/Nphies/NphiesQuarantine';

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
}
