import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  SIMULATED_DESTINATION_ENDPOINT,
  SIMULATED_SOURCE_ENDPOINT,
} from '../coverage/eligibility.service';
import { buildPaymentNotice } from '../fhir/builders/payment-notice.builder';
import {
  ContractUnavailableError,
  NPHIES_EVENTS,
  usable,
} from '../fhir/nphies-contract.v2_7';
import { SerializationError } from '../fhir/serialization';
import {
  NphiesLedgerService,
  deterministicGuid,
  returnedRows,
} from '../messaging/nphies-ledger.service';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';

type Json = Record<string, any>;

export const NPHIES_NOTICE_AUDIT = {
  SENT: 'nphies.payment-notice.send',
} as const;

/** The system of the payer's payment identifier. Simulator-only candidate: the real system is MISS-01 (T158). */
export const SIMULATED_PAYMENT_IDENTIFIER_SYSTEM =
  'urn:ziyarati:simulated:payment-identifier';
export const SIMULATED_NOTICE_IDENTIFIER_SYSTEM =
  'urn:ziyarati:simulated:payment-notice-id';

export interface PaymentNoticeView {
  id: string;
  reconciliationId: string;
  status: string;
  amount: string;
  currency: string;
  outboundMessageId: string | null;
}

const conflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.RECONCILIATION_STATE,
    message,
    {},
    HttpStatus.CONFLICT,
  );

/**
 * PaymentNotice (spec 020, task T162; V2.7 §7.8, §9.21; R-22; XCV).
 *
 *   RECEIPT_CONFIRMED -> NOTICE_SENT (the notice message is frozen in the ledger) -> NOTICE_ACKNOWLEDGED
 *
 * Sent ONLY after the bank receipt was confirmed with the exact payment amount: refused from MISMATCH, from
 * RECEIPT_CONFIRMED_WITH_DIFFERENCE (the builder asks the registry for an unanswered constant, OQ-PLN-05) and outside the
 * simulator. The acknowledgement is TRANSPORT receipt only. Nothing here touches `payments`, `refunds` or treasury.
 * The PaymentNotice fields that NPHIES defines beyond core FHIR (T163) are not built.
 */
@Injectable()
export class PaymentNoticeService {
  private readonly logger = new Logger('NphiesPaymentNotice');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly audit: ActivityAuditService,
  ) {}

  async send(
    tenantId: string,
    actorUserId: string | null,
    reconciliationId: string,
    now: Date = new Date(),
  ): Promise<PaymentNoticeView> {
    if (!isUuid(reconciliationId)) throw this.notFound();
    const [rec] = await this.dataSource.query(
      `SELECT * FROM nphies_payment_reconciliations WHERE id = $1 AND "tenantId" = $2`,
      [reconciliationId, tenantId],
    );
    if (!rec) throw this.notFound();

    const existing = await this.byReconciliation(tenantId, reconciliationId);
    if (existing) return existing;

    if (rec.status === 'MISMATCH') {
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.RECONCILIATION_MISMATCH_UNRESOLVED,
        'A payment notice is not sent from an unresolved mismatch.',
        {},
        HttpStatus.CONFLICT,
      );
    }
    if (rec.status === 'RECEIPT_CONFIRMED_WITH_DIFFERENCE') {
      throw conflict(
        'No payment notice is built after a bank difference until NPHIES answers OQ-PLN-05.',
      );
    }
    if (rec.status !== 'RECEIPT_CONFIRMED') {
      throw conflict(
        'A payment notice is sent only after the receipt is confirmed.',
      );
    }
    const gateway = this.gateways.resolve();
    if (!gateway) throw conflict('NPHIES is not enabled in this environment.');
    if (gateway.environment !== 'simulated') {
      throw conflict(
        'The payment notice is sent only in the simulator until its profile is confirmed (T163).',
      );
    }
    if (!rec.payment_identifier) {
      throw conflict(
        'The payment advice has no payment identifier to point the notice at.',
      );
    }

    const [profile] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_provider_profiles WHERE id = $1 AND "tenantId" = $2`,
      [rec.provider_profile_id, tenantId],
    );
    const [payer] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_payers WHERE id = $1`,
      [rec.payer_id],
    );
    if (!profile || !payer) throw this.notFound();

    const ids = (suffix: string) =>
      deterministicGuid(tenantId, `payment-notice:${rec.id}:${suffix}`);
    let built;
    try {
      built = buildPaymentNotice({
        environment: gateway.environment,
        senderLicence: profile.licence_value,
        payerLicence: payer.licence_value,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        identifier: {
          system: SIMULATED_NOTICE_IDENTIFIER_SYSTEM,
          value: `NOTICE-${rec.id}`,
        },
        paymentIdentifier: {
          system: SIMULATED_PAYMENT_IDENTIFIER_SYSTEM,
          value: rec.payment_identifier,
        },
        paymentDate: String(
          rec.payment_date instanceof Date
            ? rec.payment_date.toISOString()
            : (rec.payment_date ?? now.toISOString()),
        ).slice(0, 10),
        amount: Number(rec.payment_amount),
        currency: rec.currency,
        ids: {
          bundleId: ids('bundle'),
          messageHeaderId: ids('header'),
          noticeId: ids('notice'),
          providerId: ids('provider'),
          insurerId: ids('insurer'),
        },
        timestamp: now,
      });
    } catch (e) {
      if (e instanceof ContractUnavailableError) {
        throw conflict('The payment notice cannot be built: ' + e.message);
      }
      if (e instanceof SerializationError) {
        throw conflict('The payment notice is not valid: ' + e.message);
      }
      throw e;
    }

    await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `nphies-payment-notice:${rec.id}`,
      ]);
      const [cur] = await m.query(
        `SELECT status FROM nphies_payment_reconciliations WHERE id = $1 AND "tenantId" = $2 FOR UPDATE`,
        [rec.id, tenantId],
      );
      if (!cur || cur.status !== 'RECEIPT_CONFIRMED') return;
      const outcome = await this.ledger.createOutbound({
        tenantId,
        providerProfileId: rec.provider_profile_id,
        environment: gateway.environment,
        eventCode: usable(NPHIES_EVENTS.PAYMENT_NOTICE, gateway.environment),
        bundle: built.bundle,
        bytes: built.bytes,
        bundleId: built.bundleId,
        messageHeaderId: built.messageHeaderId,
        focalIdentifierSystem: SIMULATED_NOTICE_IDENTIFIER_SYSTEM,
        focalIdentifierValue: `NOTICE-${rec.id}`,
        correlationId: rec.id,
        createdByUserId: actorUserId,
        manager: m,
      });
      await m.query(
        `INSERT INTO nphies_payment_notices ("tenantId", reconciliation_id, outbound_message_id, amount, currency, status)
         VALUES ($1,$2,$3,$4,$5,'SENT')`,
        [
          tenantId,
          rec.id,
          outcome.message.id,
          rec.payment_amount,
          rec.currency,
        ],
      );
      await m.query(
        `UPDATE nphies_payment_reconciliations SET status = 'NOTICE_SENT', updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status = 'RECEIPT_CONFIRMED'`,
        [rec.id, tenantId],
      );
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_NOTICE_AUDIT.SENT,
      entityType: 'NphiesPaymentNotice',
      entityId: rec.id,
      actorUserId,
      after: { environment: gateway.environment },
    });
    const view = await this.byReconciliation(tenantId, reconciliationId);
    if (!view) throw this.notFound();
    return view;
  }

  /**
   * After the transmit of a notice: a DELIVERED message with response code `ok` acknowledges it (transport receipt only);
   * a rejected or error message marks the notice ERROR and leaves the reconciliation at NOTICE_SENT.
   */
  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    const [n] = await this.dataSource.query(
      `SELECT n.id, n.reconciliation_id, n.status, m.state, m.response_code
         FROM nphies_payment_notices n
         JOIN nphies_messages m ON m.id = n.outbound_message_id AND m."tenantId" = n."tenantId"
        WHERE n."tenantId" = $1 AND n.outbound_message_id = $2`,
      [tenantId, messageId],
    );
    if (!n || n.status === 'ACKNOWLEDGED') return;
    if (n.state === 'DELIVERED' && n.response_code === 'ok') {
      await this.dataSource.transaction(async (m) => {
        const changed = returnedRows<{ id: string }>(
          await m.query(
            `UPDATE nphies_payment_notices SET status = 'ACKNOWLEDGED', updated_at = now()
              WHERE id = $1 AND "tenantId" = $2 AND status IN ('SENT','ERROR') RETURNING id`,
            [n.id, tenantId],
          ),
        );
        if (changed.length > 0) {
          await m.query(
            `UPDATE nphies_payment_reconciliations SET status = 'NOTICE_ACKNOWLEDGED', updated_at = now()
              WHERE id = $1 AND "tenantId" = $2 AND status = 'NOTICE_SENT'`,
            [n.reconciliation_id, tenantId],
          );
        }
      });
      this.logger.log(
        JSON.stringify({
          reconciliationId: n.reconciliation_id,
          event: 'NOTICE_ACKNOWLEDGED',
        }),
      );
    } else if (
      n.state === 'REJECTED' ||
      (n.state === 'DELIVERED' && n.response_code !== 'ok')
    ) {
      await this.dataSource.query(
        `UPDATE nphies_payment_notices SET status = 'ERROR', updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status = 'SENT'`,
        [n.id, tenantId],
      );
    }
  }

  async byReconciliation(
    tenantId: string,
    reconciliationId: string,
  ): Promise<PaymentNoticeView | null> {
    const [n]: Json[] = await this.dataSource.query(
      `SELECT id, reconciliation_id, status, amount::text AS amount, currency, outbound_message_id
         FROM nphies_payment_notices WHERE "tenantId" = $1 AND reconciliation_id = $2`,
      [tenantId, reconciliationId],
    );
    return n
      ? {
          id: n.id,
          reconciliationId: n.reconciliation_id,
          status: n.status,
          amount: n.amount,
          currency: n.currency,
          outboundMessageId: n.outbound_message_id,
        }
      : null;
  }

  private notFound() {
    return nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.RECONCILIATION_NOT_FOUND,
      'Payer advice not found.',
    );
  }
}
