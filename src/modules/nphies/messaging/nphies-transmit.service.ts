import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { MetricsService } from '../../../metrics/metrics.service';

import { NphiesCredentialService } from '../config/credential.service';
import { classifyResponse } from '../fhir/response-classifier';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import {
  NphiesClientCredential,
  NphiesTransportRefusedError,
} from '../transport/nphies-gateway.provider.interface';
import { TransmitGuardService } from '../transport/transmit-guard';
import { NphiesLedgerService } from './nphies-ledger.service';
import type { ResendConfig } from './resend-policy';
import {
  DEFAULT_RESEND_CONFIG,
  decideAfterUnknown,
  kindOfEvent,
} from './resend-policy';

export const NPHIES_RESEND_CONFIG = Symbol('NPHIES_RESEND_CONFIG');
export const NPHIES_HTTP_TIMEOUT = Symbol('NPHIES_HTTP_TIMEOUT');

export type TransmitOutcome =
  | {
      result: 'SKIPPED';
      reason: 'NOT_CLAIMABLE' | 'NOT_FOUND' | 'NOT_DUE' | 'RETRY_BUDGET_SPENT';
    }
  | { result: 'HELD'; reason: string }
  | { result: 'SENT'; state: string };

/**
 * One transmit of one frozen message (spec 020, task T081). Order matters and is the whole safety argument:
 *
 *   1. read the message (tenant scoped) and the gateway of this process;
 *   2. guard (environment, entitlement, tenant flag, production_enabled, credential) and gateway pre-flight: a refusal
 *      is an EVENT; the message keeps its state and its resend budget, and no socket is opened;
 *   3. claim it (compare-and-set READY|OUTCOME_UNKNOWN -> SENDING). Losing the race means another worker has it;
 *   4. send the EXACT stored bytes; classify; record the outcome.
 *
 * An unknown outcome is never answered with a new message: the next step is chosen by the resend policy and the
 * message age is recorded. The service never logs the body.
 */
@Injectable()
export class NphiesTransmitService {
  private readonly logger = new Logger('NphiesTransmit');

  constructor(
    private readonly ledger: NphiesLedgerService,
    private readonly guard: TransmitGuardService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly credentials: NphiesCredentialService,
    @Inject(NPHIES_RESEND_CONFIG)
    private readonly resendConfig: ResendConfig = DEFAULT_RESEND_CONFIG,
    @Inject(NPHIES_HTTP_TIMEOUT) private readonly timeoutMs: number = 30_000,
    // T166: optional so every existing construction site keeps working; counts and timings only, never a payload.
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  async transmit(
    tenantId: string,
    messageId: string,
    now: Date = new Date(),
  ): Promise<TransmitOutcome> {
    const message = await this.ledger.get(tenantId, messageId);
    if (!message) return { result: 'SKIPPED', reason: 'NOT_FOUND' };
    if (message.state !== 'READY' && message.state !== 'OUTCOME_UNKNOWN') {
      return { result: 'SKIPPED', reason: 'NOT_CLAIMABLE' };
    }

    // Eligibility and budget are rechecked HERE, from the row as it is now, before anything else. A stale or duplicate
    // job (an older sweep slot, a redelivery) must neither send early nor spend a resend it does not have. These skips
    // write nothing: no event, no attempt, no budget.
    if (message.state === 'OUTCOME_UNKNOWN') {
      if (message.attemptCount > this.resendConfig.maxResends) {
        return { result: 'SKIPPED', reason: 'RETRY_BUDGET_SPENT' };
      }
      if (
        !message.nextAttemptAt ||
        message.nextAttemptAt.getTime() > now.getTime()
      ) {
        return { result: 'SKIPPED', reason: 'NOT_DUE' };
      }
    }

    const gateway = this.gateways.resolve();
    if (!gateway) {
      await this.ledger.recordRefusal(
        tenantId,
        messageId,
        'TRANSMISSION_DISABLED',
      );
      this.metrics?.recordNphiesTransmissionDisabled();
      return { result: 'HELD', reason: 'TRANSMISSION_DISABLED' };
    }

    const decision = await this.guard.check(
      tenantId,
      message.providerProfileId,
      now,
    );
    if (!decision.allowed) {
      await this.ledger.recordRefusal(tenantId, messageId, decision.refusal);
      if (decision.refusal === 'TRANSMISSION_DISABLED') {
        this.metrics?.recordNphiesTransmissionDisabled();
      }
      return { result: 'HELD', reason: decision.refusal };
    }

    // The credential is decrypted in memory only, just now, and never serialised.
    let credential: NphiesClientCredential | undefined;
    if (gateway.environment !== 'simulated') {
      credential =
        (await this.credentials.resolveForTransmit(
          tenantId,
          message.providerProfileId,
        )) ?? undefined;
    }
    try {
      gateway.assertReady?.(credential);
    } catch (e) {
      if (e instanceof NphiesTransportRefusedError) {
        const reason =
          e.refusal === 'NO_USABLE_CREDENTIAL'
            ? 'NO_USABLE_CREDENTIAL'
            : e.refusal === 'OBA_MODE_NOT_CONFIRMED'
              ? 'OBA_MODE_NOT_CONFIRMED'
              : 'ENVIRONMENT_MISMATCH';
        await this.ledger.recordRefusal(tenantId, messageId, reason);
        return { result: 'HELD', reason: e.refusal };
      }
      throw e;
    }

    const claimed = await this.ledger.claimForSending(tenantId, messageId);
    if (!claimed) return { result: 'SKIPPED', reason: 'NOT_CLAIMABLE' };

    const body = await this.ledger.loadRequestBytes(tenantId, messageId);
    const startedAt = process.hrtime.bigint();
    const sent = await gateway.transmit({
      messageId,
      correlationId: claimed.correlationId ?? messageId,
      body,
      credential,
      timeoutMs: this.timeoutMs,
    });

    const classified = classifyResponse(
      sent.kind === 'NO_RESPONSE'
        ? { kind: 'NO_RESPONSE' }
        : { kind: 'HTTP', status: sent.status, body: sent.body },
    );

    if (this.metrics) {
      this.metrics.observeNphiesExchangeLatency(
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
      this.metrics.recordNphiesMessage(
        claimed.eventCode,
        classified.transport === 'DELIVERED'
          ? `DELIVERED_${classified.responseCode}`
          : classified.transport,
        gateway.environment,
      );
    }

    // Decide the next step for an unknown outcome BEFORE recording, so next_attempt_at is written with it.
    const unknown =
      classified.transport === 'NO_RESPONSE' ||
      (classified.transport === 'DELIVERED' &&
        (classified.responseCode === 'UNKNOWN' ||
          classified.business.kind === 'UNRECOGNISED'));
    let nextAttemptAt: Date | null = null;
    let afterwards: ReturnType<typeof decideAfterUnknown> | null = null;
    if (unknown) {
      afterwards = decideAfterUnknown(
        kindOfEvent(claimed.eventCode),
        {
          resendsDone: Math.max(0, claimed.attemptCount - 1),
          focusedPollDone: false,
          statusCheckDone: false,
          messageAgeSeconds: await this.ledger.messageAgeSeconds(
            tenantId,
            messageId,
            now,
          ),
        },
        this.resendConfig,
      );
      if (afterwards.action === 'RESEND')
        nextAttemptAt = new Date(now.getTime() + afterwards.delayMs);
    }

    const state = await this.ledger.recordTransportResult(
      tenantId,
      messageId,
      classified,
      sent.kind === 'HTTP' ? sent.body : null,
      nextAttemptAt,
    );

    if (afterwards?.action === 'STALLED') {
      await this.ledger.markStalled(tenantId, messageId, afterwards.reason);
      return { result: 'SENT', state: 'STALLED' };
    }
    // FOCUSED_POLL and STATUS_CHECK are executed by the poll and status workers of a later phase; until they
    // exist the message stays OUTCOME_UNKNOWN, visible, with its bytes intact.
    this.logger.log(
      JSON.stringify({
        messageId,
        correlationId: claimed.correlationId,
        state,
        kind: sent.kind,
      }),
    );
    return { result: 'SENT', state };
  }
}
