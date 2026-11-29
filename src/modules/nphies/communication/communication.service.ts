import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  DOCUMENT_UPLOAD_POLICY,
  assertPolicyContent,
  policyAllowsMime,
} from '../../storage/storage.constants';
import { StorageService } from '../../storage/storage.service';
import { ClaimService } from '../claims/claim.service';
import { AuthorizationService } from '../authorization/authorization.service';
import {
  SIMULATED_DESTINATION_ENDPOINT,
  SIMULATED_SOURCE_ENDPOINT,
} from '../coverage/eligibility.service';
import {
  COMMUNICATION_MAX_ATTACHMENTS,
  CommunicationAttachmentInput,
  buildCommunication,
} from '../fhir/builders/communication.builder';
import {
  ContractUnavailableError,
  NPHIES_ATTACHMENT,
  NPHIES_EVENTS,
  usable,
} from '../fhir/nphies-contract.v2_7';
import { SerializationError } from '../fhir/serialization';
import { NphiesQuarantineService } from '../messaging/inbound-matcher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
  returnedRows,
} from '../messaging/nphies-ledger.service';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';

type Json = Record<string, any>;
type Env = 'simulated' | 'oba' | 'production';

export const NPHIES_COMMUNICATION_AUDIT = {
  SENT: 'nphies.communication.send',
} as const;

/** Planning value, NOT an NPHIES limit (T154 / MISS-01 gives the real one): bytes per attachment. */
export const NPHIES_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
export const NPHIES_COMMUNICATION_DOC_TYPE = 'nphies_communication';
export const SIMULATED_COMMUNICATION_IDENTIFIER_SYSTEM =
  'urn:ziyarati:simulated:communication-id';

export interface CommunicationInboundResult {
  result: 'APPLIED' | 'DUPLICATE' | 'QUARANTINED' | 'INVALID';
  communicationId?: string;
}

export interface CommunicationView {
  id: string;
  direction: string;
  aboutType: string;
  aboutId: string;
  status: string;
  outboundMessageId: string | null;
  createdAt: Date;
}

export interface RespondInput {
  aboutType: 'CLAIM' | 'AUTHORIZATION';
  aboutId: string;
  /** The inbound request being answered; omitted for a provider-initiated message. */
  inReplyToCommunicationId?: string;
  text?: string;
  attachments?: Array<{ title: string; mimeType: string; dataBase64: string }>;
}

const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.COMMUNICATION_NOT_FOUND,
    'Communication not found.',
  );
const invalid = (message: string) =>
  nphiesError(
    ErrorCode.BAD_REQUEST,
    NPHIES_REASON.COMMUNICATION_INVALID,
    message,
  );
const conflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.COMMUNICATION_INVALID,
    message,
    {},
    HttpStatus.CONFLICT,
  );

/**
 * Communication (spec 020, tasks T151, T152, T153; V2.7 §7.4.1, §7.4.2.3, §7.5, §9.11, §9.12).
 *
 *   inbound CommunicationRequest (poll) -> matched to THIS clinic's claim or authorization by the business identifier it is
 *       about -> the subject moves to INFO_REQUESTED (including one already ADJUDICATED, §7.4.1) and an OPEN inbox item is
 *       created; an unmatched or foreign request is QUARANTINED and changes nothing.
 *   outbound Communication -> text and/or attachments, answering a request or provider-initiated (also about an ADJUDICATED
 *       claim, a partial approval, §7.4.2.3). The acknowledgement is TRANSPORT receipt only: it never changes an
 *       adjudication, and a reissued ClaimResponse arrives as a new adjudication through the inbound path.
 *
 * Every attachment passes the existing storage policy BEFORE upload: MIME allow-list, magic bytes, a size limit (planning
 * value), then the stored object is read back through `StorageService.downloadObject`, which refuses an infected or
 * unscanned file (the malware-scan policy). The NPHIES attachment rules are T154 (blocked on MISS-01).
 */
@Injectable()
export class CommunicationService {
  private readonly logger = new Logger('NphiesCommunication');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly quarantine: NphiesQuarantineService,
    private readonly claims: ClaimService,
    private readonly authorizations: AuthorizationService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly storage: StorageService,
    private readonly audit: ActivityAuditService,
  ) {}

  // --- inbound -------------------------------------------------------------------------------------------------------

  async applyInbound(
    tenantId: string,
    providerProfileId: string,
    environment: Env,
    bytes: Buffer,
  ): Promise<CommunicationInboundResult> {
    let doc: Json;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      return { result: 'INVALID' };
    }
    const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : [];
    const header: Json = entries[0]?.resource ?? {};
    const request = entries
      .slice(1)
      .map((e) => e?.resource ?? {})
      .find((r) => r.resourceType === 'CommunicationRequest');
    if (
      !request ||
      typeof doc.id !== 'string' ||
      typeof header.id !== 'string'
    ) {
      return { result: 'INVALID' };
    }

    const viaClaim = await this.claims.applyInbound(
      tenantId,
      providerProfileId,
      environment,
      bytes,
    );
    let aboutType: 'CLAIM' | 'AUTHORIZATION' | null = null;
    let aboutId: string | null = null;
    if (viaClaim.result === 'APPLIED') {
      aboutType = 'CLAIM';
      aboutId = viaClaim.claimId;
    } else if (viaClaim.result === 'UNMATCHED') {
      const viaAuth = await this.authorizations.applyInbound(
        tenantId,
        providerProfileId,
        environment,
        bytes,
      );
      if (viaAuth.result === 'APPLIED') {
        aboutType = 'AUTHORIZATION';
        aboutId = viaAuth.authorizationId;
      }
    } else if (viaClaim.result === 'INVALID') {
      return { result: 'INVALID' };
    }

    if (!aboutType || !aboutId) {
      // Unmatched or foreign: keep the evidence, quarantine, change NO state (T151).
      const { message } = await this.ledger.recordInbound({
        tenantId,
        providerProfileId,
        environment,
        eventCode: 'communication-request',
        bundleId: doc.id,
        messageHeaderId: header.id,
        responseToMessageId: null,
        bytes,
        correlationId: null,
        storeEvidence: true,
      });
      const [ev] = await this.dataSource.query(
        `SELECT id FROM nphies_exchange_evidence WHERE "tenantId" = $1 AND message_id = $2 AND kind = 'POLLED'`,
        [tenantId, message.id],
      );
      if (ev) {
        const [already] = await this.dataSource.query(
          `SELECT 1 FROM nphies_quarantine WHERE "tenantId" = $1 AND inbound_evidence_id = $2`,
          [tenantId, ev.id],
        );
        if (!already) {
          await this.quarantine.quarantine(
            tenantId,
            providerProfileId,
            ev.id,
            'UNKNOWN_REFERENCE',
            'COMMUNICATION_REQUEST_NOT_MATCHED',
          );
        }
      }
      return { result: 'QUARANTINED' };
    }

    const [inbound] = await this.dataSource.query(
      `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND environment = $2 AND bundle_id = $3 AND direction = 'INBOUND'`,
      [tenantId, environment, doc.id],
    );
    if (!inbound) return { result: 'INVALID' };
    const [seen] = await this.dataSource.query(
      `SELECT id FROM nphies_communications WHERE "tenantId" = $1 AND inbound_message_id = $2`,
      [tenantId, inbound.id],
    );
    if (seen) return { result: 'DUPLICATE', communicationId: seen.id };
    const payerId = await this.subjectPayer(tenantId, aboutType, aboutId);
    const rows = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `INSERT INTO nphies_communications ("tenantId", direction, about_type, about_id, payer_id, inbound_message_id, status)
         VALUES ($1,'INBOUND_REQUEST',$2,$3,$4,$5,'OPEN') RETURNING id`,
        [tenantId, aboutType, aboutId, payerId, inbound.id],
      ),
    );
    return { result: 'APPLIED', communicationId: rows[0].id };
  }

  // --- outbound ------------------------------------------------------------------------------------------------------

  async respond(
    tenantId: string,
    actorUserId: string | null,
    input: RespondInput,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ communication: CommunicationView; created: boolean }> {
    if (!isUuid(input.aboutId)) throw notFound();
    const gateway = this.gateways.resolve();
    if (!gateway) throw conflict('NPHIES is not enabled in this environment.');
    if (gateway.environment !== 'simulated') {
      throw conflict(
        'Communications are sent only in the simulator until the NPHIES attachment and payload rules are confirmed (T154).',
      );
    }
    const subject = await this.subject(
      tenantId,
      input.aboutType,
      input.aboutId,
    );
    if (!subject.outboundMessageId) {
      throw conflict('The subject has not been sent to NPHIES yet.');
    }

    let replyTo: Json | null = null;
    if (input.inReplyToCommunicationId) {
      if (!isUuid(input.inReplyToCommunicationId)) throw notFound();
      const [r] = await this.dataSource.query(
        `SELECT * FROM nphies_communications WHERE id = $1 AND "tenantId" = $2 AND direction = 'INBOUND_REQUEST'`,
        [input.inReplyToCommunicationId, tenantId],
      );
      if (
        !r ||
        r.about_id !== input.aboutId ||
        r.about_type !== input.aboutType
      ) {
        throw notFound();
      }
      replyTo = r;
    }

    const ids = (suffix: string) =>
      deterministicGuid(
        tenantId,
        `communication:${input.aboutType}:${input.aboutId}:${idempotencyKey}:${suffix}`,
      );
    const [existing] = await this.dataSource.query(
      `SELECT c.id FROM nphies_communications c
         JOIN nphies_messages m ON m.id = c.outbound_message_id AND m."tenantId" = c."tenantId"
        WHERE c."tenantId" = $1 AND m.bundle_id = $2`,
      [tenantId, ids('bundle')],
    );
    if (existing) {
      return {
        communication: await this.get(tenantId, existing.id),
        created: false,
      };
    }

    const attachments = await this.validatedAttachments(
      tenantId,
      input.attachments ?? [],
    );

    const [profile] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_provider_profiles WHERE id = $1 AND "tenantId" = $2`,
      [subject.providerProfileId, tenantId],
    );
    const [payer] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_payers WHERE id = $1`,
      [subject.payerId],
    );
    if (!profile || !payer) throw notFound();

    const identifierValue = `COMM-${ids('communication')}`;
    let inReplyIdentifier: { system: string; value: string } | undefined;
    if (replyTo) {
      const [m] = await this.dataSource.query(
        `SELECT message_header_id FROM nphies_messages WHERE id = $1 AND "tenantId" = $2`,
        [replyTo.inbound_message_id, tenantId],
      );
      if (m) {
        inReplyIdentifier = {
          system: SIMULATED_COMMUNICATION_IDENTIFIER_SYSTEM,
          value: String(m.message_header_id),
        };
      }
    }
    let built;
    try {
      built = buildCommunication({
        environment: gateway.environment,
        senderLicence: profile.licence_value,
        payerLicence: payer.licence_value,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        identifier: {
          system: SIMULATED_COMMUNICATION_IDENTIFIER_SYSTEM,
          value: identifierValue,
        },
        about: {
          system: subject.identifierSystem,
          value: subject.identifierValue,
        },
        inResponseTo: inReplyIdentifier,
        text: input.text,
        attachments,
        ids: {
          bundleId: ids('bundle'),
          messageHeaderId: ids('header'),
          communicationId: ids('communication'),
          providerId: ids('provider'),
          insurerId: ids('insurer'),
        },
        timestamp: now,
      });
    } catch (e) {
      if (
        e instanceof SerializationError ||
        e instanceof ContractUnavailableError
      ) {
        throw invalid(e.message);
      }
      throw e;
    }

    const commId = await this.dataSource.transaction(async (m) => {
      const outcome = await this.ledger.createOutbound({
        tenantId,
        providerProfileId: subject.providerProfileId,
        environment: gateway.environment,
        eventCode: usable(NPHIES_EVENTS.COMMUNICATION, gateway.environment),
        bundle: built.bundle,
        bytes: built.bytes,
        bundleId: built.bundleId,
        messageHeaderId: built.messageHeaderId,
        focalIdentifierSystem: SIMULATED_COMMUNICATION_IDENTIFIER_SYSTEM,
        focalIdentifierValue: identifierValue,
        correlationId: subject.id,
        createdByUserId: actorUserId,
        responseToMessageId: null,
        manager: m,
      });
      const rows = returnedRows<{ id: string }>(
        await m.query(
          `INSERT INTO nphies_communications ("tenantId", direction, about_type, about_id, payer_id, outbound_message_id, payload_summary, status)
           VALUES ($1,'OUTBOUND',$2,$3,$4,$5,$6,'OPEN') RETURNING id`,
          [
            tenantId,
            input.aboutType,
            input.aboutId,
            subject.payerId,
            outcome.message.id,
            // a coded summary only, never the text or file names
            `text:${input.text ? 'yes' : 'no'};attachments:${attachments.length}`,
          ],
        ),
      );
      if (replyTo) {
        await m.query(
          `UPDATE nphies_communications SET status = 'RESPONDED', updated_at = now()
            WHERE id = $1 AND "tenantId" = $2 AND status = 'OPEN'`,
          [replyTo.id, tenantId],
        );
      }
      return rows[0].id;
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_COMMUNICATION_AUDIT.SENT,
      entityType: 'NphiesCommunication',
      entityId: commId,
      actorUserId,
      after: {
        aboutType: input.aboutType,
        attachments: attachments.length,
        inReplyTo: replyTo?.id ?? null,
      },
    });
    return { communication: await this.get(tenantId, commId), created: true };
  }

  /**
   * T153: the storage policy for every attachment, BEFORE anything is sent. A disallowed type, a content that does not match
   * its type, an oversized or empty file, or an unscanned or infected stored file is refused.
   */
  private async validatedAttachments(
    tenantId: string,
    raw: NonNullable<RespondInput['attachments']>,
  ): Promise<CommunicationAttachmentInput[]> {
    if (raw.length > COMMUNICATION_MAX_ATTACHMENTS) {
      throw invalid(`At most ${COMMUNICATION_MAX_ATTACHMENTS} attachments.`);
    }
    const out: CommunicationAttachmentInput[] = [];
    for (const a of raw) {
      // V2.7 §3.4.1 lists only PDF and JPEG; the storage allow-list is wider, so the NPHIES set is checked first.
      if (
        ![
          NPHIES_ATTACHMENT.MIME_PDF.value,
          NPHIES_ATTACHMENT.MIME_JPEG.value,
        ].includes(a.mimeType) ||
        !policyAllowsMime(DOCUMENT_UPLOAD_POLICY, a.mimeType)
      ) {
        throw invalid(`Attachment type "${a.mimeType}" is not accepted.`);
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(a.dataBase64 ?? '')) {
        throw invalid('Attachment data must be base64.');
      }
      const buffer = Buffer.from(a.dataBase64, 'base64');
      if (buffer.length === 0 || buffer.length > NPHIES_ATTACHMENT_MAX_BYTES) {
        throw invalid('Attachment is empty or over the size limit.');
      }
      try {
        assertPolicyContent(buffer, a.mimeType, DOCUMENT_UPLOAD_POLICY);
      } catch {
        throw invalid('Attachment content does not match its type.');
      }
      const stored = await this.storage.upload({
        tenantId,
        docType: NPHIES_COMMUNICATION_DOC_TYPE,
        originalName: a.title,
        mimeType: a.mimeType,
        size: buffer.length,
        buffer,
      });
      let readBack: Buffer;
      try {
        // Refuses an infected or unscanned object (F-51): the bytes that go out are the bytes that passed the scan.
        readBack = await this.storage.downloadObject(
          stored.storageKey,
          tenantId,
          NPHIES_ATTACHMENT_MAX_BYTES,
        );
      } catch {
        throw conflict(
          'An attachment has not passed the malware scan yet. Try again shortly.',
        );
      }
      out.push({
        contentType: a.mimeType,
        title: a.title.slice(0, 120),
        dataBase64: readBack.toString('base64'),
        size: readBack.length,
      });
    }
    return out;
  }

  /** The transmit outcome of an outbound Communication: transport acknowledgement closes it, nothing else changes. */
  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    const [c] = await this.dataSource.query(
      `SELECT c.id, c.status, m.state, m.response_code
         FROM nphies_communications c
         JOIN nphies_messages m ON m.id = c.outbound_message_id AND m."tenantId" = c."tenantId"
        WHERE c."tenantId" = $1 AND c.outbound_message_id = $2 AND c.direction = 'OUTBOUND'`,
      [tenantId, messageId],
    );
    if (!c || c.status !== 'OPEN') return;
    if (c.state === 'DELIVERED' && c.response_code === 'ok') {
      await this.dataSource.query(
        `UPDATE nphies_communications SET status = 'CLOSED', updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status = 'OPEN'`,
        [c.id, tenantId],
      );
    }
  }

  // --- read ----------------------------------------------------------------------------------------------------------

  async list(
    tenantId: string,
    filter: { status?: string; direction?: string } = {},
  ): Promise<CommunicationView[]> {
    const rows: Json[] = await this.dataSource.query(
      `SELECT id, direction, about_type, about_id, status, outbound_message_id, created_at
         FROM nphies_communications
        WHERE "tenantId" = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR direction = $3)
        ORDER BY created_at DESC LIMIT 200`,
      [tenantId, filter.status ?? null, filter.direction ?? null],
    );
    return rows.map((r) => this.view(r));
  }

  async get(tenantId: string, id: string): Promise<CommunicationView> {
    if (!isUuid(id)) throw notFound();
    const [r] = await this.dataSource.query(
      `SELECT id, direction, about_type, about_id, status, outbound_message_id, created_at
         FROM nphies_communications WHERE id = $1 AND "tenantId" = $2`,
      [id, tenantId],
    );
    if (!r) throw notFound();
    return this.view(r);
  }

  private view(r: Json): CommunicationView {
    return {
      id: r.id,
      direction: r.direction,
      aboutType: r.about_type,
      aboutId: r.about_id,
      status: r.status,
      outboundMessageId: r.outbound_message_id,
      createdAt: r.created_at,
    };
  }

  // --- internals -----------------------------------------------------------------------------------------------------

  private async subject(
    tenantId: string,
    type: 'CLAIM' | 'AUTHORIZATION',
    id: string,
  ): Promise<{
    id: string;
    providerProfileId: string;
    payerId: string;
    identifierSystem: string;
    identifierValue: string;
    outboundMessageId: string | null;
  }> {
    const table = type === 'CLAIM' ? 'nphies_claims' : 'nphies_authorizations';
    const [row] = await this.dataSource.query(
      `SELECT id, provider_profile_id, payer_id, identifier_system, identifier_value, outbound_message_id
         FROM ${table} WHERE id = $1 AND "tenantId" = $2`,
      [id, tenantId],
    );
    if (!row) throw notFound();
    return {
      id: row.id,
      providerProfileId: row.provider_profile_id,
      payerId: row.payer_id,
      identifierSystem: row.identifier_system,
      identifierValue: row.identifier_value,
      outboundMessageId: row.outbound_message_id,
    };
  }

  private async subjectPayer(
    tenantId: string,
    type: 'CLAIM' | 'AUTHORIZATION',
    id: string,
  ): Promise<string> {
    return (await this.subject(tenantId, type, id)).payerId;
  }
}
