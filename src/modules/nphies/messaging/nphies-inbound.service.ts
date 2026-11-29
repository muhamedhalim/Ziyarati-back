import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AuthorizationService } from '../authorization/authorization.service';
import { ClaimService } from '../claims/claim.service';
import { CommunicationService } from '../communication/communication.service';
import { NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import { processInbound } from '../fhir/validators/inbound.validator';
import { ReconciliationService } from '../payments/reconciliation.service';
import { NphiesEvidenceCipher } from './nphies-evidence-cipher.service';
import { NphiesQuarantineService } from './inbound-matcher.service';
import { NphiesLedgerService } from './nphies-ledger.service';

type Json = Record<string, any>;
type Env = 'simulated' | 'oba' | 'production';

export type InboundDispatchResult = {
  /** The message type that was dispatched (a sanitised event code), or `unknown`. */
  type: string;
  result: 'APPLIED' | 'DUPLICATE' | 'QUARANTINED' | 'UNMATCHED' | 'INVALID';
};

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The message types the clinic PROCESSES when they arrive (spec 020, task T145; R-09; TXN-CHK033/034). Everything else is
 * kept as evidence and QUARANTINED without any business effect: Advanced Authorization (payer flow, OQ-SCOPE-02), a fraud
 * notification, any request addressed to a payer (a clinic exposes NO HIC endpoint), a Task response delivered by poll
 * (cancel and status answers are read from their own transmit response; T146/T107) and anything unknown.
 */
export const PROCESSED_INBOUND_EVENTS: ReadonlySet<string> = new Set([
  NPHIES_EVENTS.CLAIM_RESPONSE.value as string,
  NPHIES_EVENTS.PRIORAUTH_RESPONSE.value as string,
  NPHIES_EVENTS.COMMUNICATION_REQUEST.value as string,
  NPHIES_EVENTS.PAYMENT_RECONCILIATION.value as string,
]);

const TASK_RESPONSE_EVENTS: ReadonlySet<string> = new Set([
  NPHIES_EVENTS.CANCEL_RESPONSE.value as string,
  NPHIES_EVENTS.STATUS_RESPONSE.value as string,
]);

/**
 * Inbound dispatch (spec 020, task T145). It receives ONE inbound message (a poll result) for ONE provider profile and sends
 * it to the owner of its type. The type comes from the validated MessageHeader, never from the payload content; a payload
 * identifier is never trusted to pick a tenant (the tenant and profile are the poll run's). Idempotent per inbound
 * MessageHeader.id: every owner records the inbound row by Bundle id, so a replay applies nothing twice. An invalid or
 * unmatched message changes NO business state (R-09).
 */
@Injectable()
export class NphiesInboundService {
  private readonly logger = new Logger('NphiesInbound');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly quarantine: NphiesQuarantineService,
    private readonly claims: ClaimService,
    private readonly authorizations: AuthorizationService,
    private readonly communications: CommunicationService,
    private readonly reconciliations: ReconciliationService,
    private readonly evidenceCipher: NphiesEvidenceCipher,
  ) {}

  async dispatch(
    tenantId: string,
    providerProfileId: string,
    environment: Env,
    bytes: Buffer,
  ): Promise<InboundDispatchResult> {
    const processed = processInbound(bytes);
    let doc: Json;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      return { type: 'unknown', result: 'INVALID' };
    }
    const header: Json = doc?.entry?.[0]?.resource ?? {};
    const rawCode = String(header.eventCoding?.code ?? '');
    const type = /^[a-z][a-z-]{0,60}$/.test(rawCode) ? rawCode : 'unknown';
    const addressable =
      typeof doc?.id === 'string' &&
      GUID_RE.test(doc.id) &&
      typeof header?.id === 'string' &&
      GUID_RE.test(header.id);

    if (processed.status !== 'MAPPED') {
      if (!addressable) return { type, result: 'INVALID' };
      await this.keepAndQuarantine(
        tenantId,
        providerProfileId,
        environment,
        bytes,
        doc,
        header,
        type,
        'PROFILE_INVALID',
        `INBOUND_${processed.reason}`,
      );
      return { type, result: 'QUARANTINED' };
    }
    if (!addressable) return { type, result: 'INVALID' };

    if (!PROCESSED_INBOUND_EVENTS.has(type)) {
      const summary = TASK_RESPONSE_EVENTS.has(type)
        ? `UNSUPPORTED_POLLED_TYPE:${type}`
        : `OUT_OF_SCOPE_TYPE:${type}`;
      await this.keepAndQuarantine(
        tenantId,
        providerProfileId,
        environment,
        bytes,
        doc,
        header,
        type,
        'PROFILE_INVALID',
        summary,
      );
      this.logger.log(
        JSON.stringify({ type, result: 'QUARANTINED', why: 'TYPE' }),
      );
      return { type, result: 'QUARANTINED' };
    }

    if (type === NPHIES_EVENTS.PAYMENT_RECONCILIATION.value) {
      const r = await this.reconciliations.applyInbound(
        tenantId,
        providerProfileId,
        environment,
        bytes,
      );
      return { type, result: r.result === 'INVALID' ? 'INVALID' : r.result };
    }
    if (type === NPHIES_EVENTS.COMMUNICATION_REQUEST.value) {
      const r = await this.communications.applyInbound(
        tenantId,
        providerProfileId,
        environment,
        bytes,
      );
      return { type, result: r.result };
    }

    // claim-response and priorauth-response: matched by MessageHeader.response.identifier to a message of THIS clinic.
    const viaClaim = await this.claims.applyInbound(
      tenantId,
      providerProfileId,
      environment,
      bytes,
    );
    if (viaClaim.result === 'APPLIED') return { type, result: 'APPLIED' };
    if (viaClaim.result === 'INVALID') return { type, result: 'INVALID' };
    const viaAuth = await this.authorizations.applyInbound(
      tenantId,
      providerProfileId,
      environment,
      bytes,
    );
    if (viaAuth.result === 'APPLIED') return { type, result: 'APPLIED' };
    await this.keepAndQuarantine(
      tenantId,
      providerProfileId,
      environment,
      bytes,
      doc,
      header,
      type,
      'NO_MATCH',
      'RESPONSE_NOT_MATCHED',
    );
    return { type, result: 'QUARANTINED' };
  }

  /**
   * Replays a stored POLLED message (`nphies.inbound.apply`, payload = identifiers only). Idempotent: every owner records the
   * inbound row by Bundle id, so applying the same evidence twice changes nothing the second time.
   */
  async applyEvidence(
    tenantId: string,
    providerProfileId: string,
    evidenceId: string,
  ): Promise<InboundDispatchResult> {
    const [row] = await this.dataSource.query(
      `SELECT e.id, e.message_id, e.body_enc, e.kind, m.environment FROM nphies_exchange_evidence e
         JOIN nphies_messages m ON m.id = e.message_id AND m."tenantId" = e."tenantId"
        WHERE e.id = $1 AND e."tenantId" = $2 AND e.kind = 'POLLED' AND m.provider_profile_id = $3`,
      [evidenceId, tenantId, providerProfileId],
    );
    if (!row) return { type: 'unknown', result: 'INVALID' };
    const bytes = Buffer.from(
      await this.evidenceCipher.readBody({
        id: row.id,
        tenantId,
        messageId: row.message_id,
        kind: row.kind,
        bodyEnc: row.body_enc,
      }),
      'utf8',
    );
    return this.dispatch(
      tenantId,
      providerProfileId,
      row.environment as Env,
      bytes,
    );
  }

  /** Keeps the exact bytes as evidence (encrypted) and opens ONE quarantine item for them. No business state changes. */
  private async keepAndQuarantine(
    tenantId: string,
    providerProfileId: string,
    environment: Env,
    bytes: Buffer,
    doc: Json,
    header: Json,
    eventCode: string,
    reason:
      | 'NO_MATCH'
      | 'MULTI_MATCH'
      | 'UNKNOWN_REFERENCE'
      | 'PROFILE_INVALID',
    summary: string,
  ): Promise<void> {
    const { message } = await this.ledger.recordInbound({
      tenantId,
      providerProfileId,
      environment,
      eventCode: eventCode.slice(0, 120),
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
    if (!ev) return;
    const [already] = await this.dataSource.query(
      `SELECT 1 FROM nphies_quarantine WHERE "tenantId" = $1 AND inbound_evidence_id = $2`,
      [tenantId, ev.id],
    );
    if (already) return;
    await this.quarantine.quarantine(
      tenantId,
      providerProfileId,
      ev.id,
      reason,
      summary,
    );
  }
}
