import { createHash, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { OutboxJob } from '../../../entities/Campaigns/OutboxJob';
import { NphiesExchangeEvidence } from '../../../entities/Nphies/NphiesExchangeEvidence';
import { NphiesMessage } from '../../../entities/Nphies/NphiesMessage';
import { JOB, QUEUE } from '../../../queue/queue.constants';
import { Classified } from '../fhir/response-classifier';
import { assertOutboundValid } from '../fhir/validators/outbound-structural.validator';
import { nphiesError, NPHIES_REASON } from '../nphies.errors';
import { NphiesEvidenceCipher } from './nphies-evidence-cipher.service';

/** State machine S0 (data-model): the only legal transitions. */
export type MessageState =
  | 'READY'
  | 'SENDING'
  | 'DELIVERED'
  | 'REJECTED'
  | 'OUTCOME_UNKNOWN'
  | 'STALLED';

export const LEGAL_TRANSITIONS: Readonly<
  Record<MessageState, readonly MessageState[]>
> = {
  READY: ['SENDING'],
  SENDING: ['DELIVERED', 'REJECTED', 'OUTCOME_UNKNOWN'],
  OUTCOME_UNKNOWN: ['SENDING', 'DELIVERED', 'STALLED'],
  STALLED: [],
  DELIVERED: [],
  REJECTED: [],
};

export interface CreateOutboundInput {
  tenantId: string;
  providerProfileId: string;
  environment: 'simulated' | 'oba' | 'production';
  eventCode: string;
  /** The built Bundle object (validated structurally before anything is persisted). */
  bundle: Record<string, unknown>;
  /** The exact bytes of that Bundle. */
  bytes: Buffer;
  bundleId: string;
  messageHeaderId: string;
  focalIdentifierSystem?: string | null;
  focalIdentifierValue?: string | null;
  correlationId: string;
  createdByUserId?: string | null;
  responseToMessageId?: string | null;
  /**
   * Phase 5 (T118): run inside the caller's transaction, so a claim snapshot freezes in ONE transaction with its message.
   * Omitted = the ledger opens its own transaction (every earlier caller). The caller must have checked that no message
   * with this Bundle.id exists yet, because a unique violation would abort the outer transaction.
   */
  manager?: EntityManager;
}

export interface RefusalEvent {
  reason:
    | 'NO_USABLE_CREDENTIAL'
    | 'TRANSMISSION_DISABLED'
    | 'ENVIRONMENT_MISMATCH'
    | 'OBA_MODE_NOT_CONFIRMED';
}

/** TypeORM returns [rows, affectedCount] for UPDATE ... RETURNING on Postgres; normalise to the rows. */
export function returnedRows<T = any>(res: unknown): T[] {
  if (
    Array.isArray(res) &&
    res.length === 2 &&
    Array.isArray(res[0]) &&
    typeof res[1] === 'number'
  )
    return res[0] as T[];
  return res as T[];
}

export const sha256Hex = (b: Buffer): string =>
  createHash('sha256').update(b).digest('hex');

/** A stable GUID from a tenant and an Idempotency-Key: the same key always yields the same Bundle.id. */
export function deterministicGuid(
  tenantId: string,
  idempotencyKey: string,
): string {
  const h = createHash('sha256')
    .update(`${tenantId}:${idempotencyKey}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The NPHIES message ledger (spec 020, task T079; research R-06).
 *
 *  - PERSIST BEFORE TRANSMIT: the exact bytes (encrypted), their SHA-256, the ids, the correlation id, the first
 *    event and the outbox row are written in ONE transaction. A crash before commit sends nothing; a crash after
 *    commit leaves a READY row the outbox relay (or the maintenance sweep) will drive. Nothing is ever regenerated.
 *  - EVERY transition is a compare-and-set on the current state, and only those of S0 are possible.
 *  - An invalid bundle is refused BEFORE any write.
 * Every query is scoped by `"tenantId"`.
 */
@Injectable()
export class NphiesLedgerService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly evidenceCipher: NphiesEvidenceCipher,
  ) {}

  async createOutbound(
    input: CreateOutboundInput,
  ): Promise<{ message: NphiesMessage; created: boolean }> {
    assertOutboundValid(input.bundle);
    const sha = sha256Hex(input.bytes);
    // The id is chosen first so the ciphertext can be bound to it (AAD) before the transaction opens: a key-service
    // call never runs while a database transaction is held.
    const messageId = randomUUID();
    const requestEnc = await this.evidenceCipher.encrypt(
      input.bytes.toString('utf8'),
      { tenantId: input.tenantId, messageId, kind: 'REQUEST' },
    );

    try {
      const body = async (m: EntityManager) => {
        const existing = await this.findByBundle(
          m,
          input.tenantId,
          input.environment,
          input.bundleId,
        );
        if (existing) return { message: existing, created: false };

        const message = await m.save(
          m.create(NphiesMessage, {
            id: messageId,
            tenantId: input.tenantId,
            providerProfileId: input.providerProfileId,
            environment: input.environment,
            direction: 'OUTBOUND',
            eventCode: input.eventCode,
            bundleId: input.bundleId,
            messageHeaderId: input.messageHeaderId,
            focalIdentifierSystem: input.focalIdentifierSystem ?? null,
            focalIdentifierValue: input.focalIdentifierValue ?? null,
            responseToMessageId: input.responseToMessageId ?? null,
            requestSha256: sha,
            state: 'READY',
            correlationId: input.correlationId,
            createdByUserId: input.createdByUserId ?? null,
          }),
        );
        await m.query(
          `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256) VALUES ($1, $2, 'REQUEST', $3, $4, $5)`,
          [input.tenantId, message.id, requestEnc, input.bytes.length, sha],
        );
        await this.appendEvent(
          m,
          input.tenantId,
          message.id,
          null,
          'READY',
          null,
          'system',
          input.correlationId,
        );
        await m.save(
          m.create(OutboxJob, {
            queue: QUEUE.NPHIES_OUTBOUND,
            job_name: JOB.NPHIES_TRANSMIT,
            dedupe_key: `nphies:tx:${message.id}:${message.attemptCount + 1}`,
            // identifiers only (XCVIII): no PHI, no FHIR
            payload: {
              tenantId: input.tenantId,
              messageId: message.id,
              correlationId: input.correlationId,
            },
          }),
        );
        return { message, created: true };
      };
      return input.manager
        ? await body(input.manager)
        : await this.dataSource.transaction(body);
    } catch (e: any) {
      // A concurrent identical idempotency key: the unique bundle constraint decides, the loser reads the winner.
      if (e?.code === '23505') {
        const existing = await this.findByBundle(
          this.dataSource.manager,
          input.tenantId,
          input.environment,
          input.bundleId,
        );
        if (existing) return { message: existing, created: false };
      }
      throw e;
    }
  }

  /**
   * Records ONE inbound message (a response that arrived by poll, or the synchronous answer of a transmit) as an INBOUND
   * row of the ledger, so an adjudication can reference it. Idempotent on `(tenant, environment, Bundle.id)`: the same
   * inbound Bundle is never recorded twice. `storeEvidence` keeps the exact inbound bytes (encrypted, kind POLLED) for a
   * message that has no other copy; the synchronous answer of a transmit is already stored as the RESPONSE evidence of
   * its request, so it passes `false`. Nothing here changes the state of any other message.
   */
  async recordInbound(input: {
    tenantId: string;
    providerProfileId: string;
    environment: 'simulated' | 'oba' | 'production';
    eventCode: string;
    bundleId: string;
    messageHeaderId: string;
    responseToMessageId: string | null;
    bytes: Buffer;
    correlationId: string | null;
    storeEvidence: boolean;
  }): Promise<{ message: NphiesMessage; created: boolean }> {
    const sha = sha256Hex(input.bytes);
    const messageId = randomUUID();
    const bodyEnc = input.storeEvidence
      ? await this.evidenceCipher.encrypt(input.bytes.toString('utf8'), {
          tenantId: input.tenantId,
          messageId,
          kind: 'POLLED',
        })
      : null;
    try {
      return await this.dataSource.transaction(async (m) => {
        const existing = await this.findByBundle(
          m,
          input.tenantId,
          input.environment,
          input.bundleId,
        );
        if (existing) return { message: existing, created: false };
        const message = await m.save(
          m.create(NphiesMessage, {
            id: messageId,
            tenantId: input.tenantId,
            providerProfileId: input.providerProfileId,
            environment: input.environment,
            direction: 'INBOUND',
            eventCode: input.eventCode,
            bundleId: input.bundleId,
            messageHeaderId: input.messageHeaderId,
            responseToMessageId: input.responseToMessageId,
            requestSha256: sha,
            state: 'DELIVERED',
            transportOutcome: 'DELIVERED',
            responseCode: 'ok',
            correlationId: input.correlationId,
          }),
        );
        if (bodyEnc) {
          await m.query(
            `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256) VALUES ($1, $2, 'POLLED', $3, $4, $5)`,
            [input.tenantId, message.id, bodyEnc, input.bytes.length, sha],
          );
        }
        await this.appendEvent(
          m,
          input.tenantId,
          message.id,
          null,
          'DELIVERED',
          'INBOUND_RECORDED',
          'system',
          input.correlationId,
        );
        return { message, created: true };
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        const existing = await this.findByBundle(
          this.dataSource.manager,
          input.tenantId,
          input.environment,
          input.bundleId,
        );
        if (existing) return { message: existing, created: false };
      }
      throw e;
    }
  }

  /** CAS READY|OUTCOME_UNKNOWN -> SENDING. Returns null when another worker won or the state is not claimable. */
  async claimForSending(
    tenantId: string,
    messageId: string,
    actor = 'worker',
  ): Promise<NphiesMessage | null> {
    return this.dataSource.transaction(async (m) => {
      const rows: any[] = returnedRows(
        await m.query(
          `UPDATE nphies_messages
            SET state = 'SENDING', attempt_count = attempt_count + 1, last_attempt_at = now(), next_attempt_at = NULL, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND direction = 'OUTBOUND' AND state IN ('READY','OUTCOME_UNKNOWN')
        RETURNING id, state, attempt_count, correlation_id`,
          [messageId, tenantId],
        ),
      );
      if (rows.length === 0) return null;
      const message = await m.findOneOrFail(NphiesMessage, {
        where: { id: messageId, tenantId },
      });
      // the previous state is known from the attempt number: the first claim leaves READY
      const from: MessageState =
        message.attemptCount <= 1 ? 'READY' : 'OUTCOME_UNKNOWN';
      await this.appendEvent(
        m,
        tenantId,
        messageId,
        from,
        'SENDING',
        null,
        actor,
        message.correlationId,
      );
      return message;
    });
  }

  /** The exact stored request bytes, decrypted in memory. Never logged. */
  async loadRequestBytes(tenantId: string, messageId: string): Promise<Buffer> {
    const row = await this.dataSource
      .getRepository(NphiesExchangeEvidence)
      .findOne({ where: { tenantId, messageId, kind: 'REQUEST' } });
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.MESSAGE_NOT_FOUND,
        'Message evidence not found.',
      );
    }
    return Buffer.from(await this.evidenceCipher.readBody(row), 'utf8');
  }

  /** The stored response bytes of a message, decrypted in memory, or null when none was recorded. Never logged. */
  async loadResponseBytes(
    tenantId: string,
    messageId: string,
  ): Promise<Buffer | null> {
    const row = await this.dataSource
      .getRepository(NphiesExchangeEvidence)
      .findOne({ where: { tenantId, messageId, kind: 'RESPONSE' } });
    if (!row) return null;
    return Buffer.from(await this.evidenceCipher.readBody(row), 'utf8');
  }

  /**
   * Applies the outcome of one transmit to a message that is SENDING. NO_RESPONSE and any response that cannot be
   * understood (unknown response code, unrecognised business content) become OUTCOME_UNKNOWN, never DELIVERED (XCIX).
   */
  async recordTransportResult(
    tenantId: string,
    messageId: string,
    classified: Classified,
    responseBytes: Buffer | null,
    nextAttemptAt: Date | null,
  ): Promise<MessageState> {
    let to: MessageState;
    let transportOutcome: string | null = null;
    let responseCode: string | null = null;
    let reason: string | null = null;

    if (classified.transport === 'NO_RESPONSE') {
      to = 'OUTCOME_UNKNOWN';
      transportOutcome = 'NO_RESPONSE';
      reason = 'NO_RESPONSE';
    } else if (classified.transport === 'REJECTED_BY_NPHIES') {
      to = 'REJECTED';
      transportOutcome = 'REJECTED_BY_NPHIES';
      reason = 'OPERATION_OUTCOME';
    } else if (
      classified.responseCode === 'UNKNOWN' ||
      classified.business.kind === 'UNRECOGNISED'
    ) {
      to = 'OUTCOME_UNKNOWN';
      reason = 'UNRECOGNISED_RESPONSE';
    } else {
      to = 'DELIVERED';
      transportOutcome = 'DELIVERED';
      responseCode = classified.responseCode;
      reason =
        classified.responseCode === 'ok' ? null : classified.responseCode;
    }

    const responseEnc =
      responseBytes && responseBytes.length > 0
        ? await this.evidenceCipher.encrypt(responseBytes.toString('utf8'), {
            tenantId,
            messageId,
            kind: 'RESPONSE',
          })
        : null;
    await this.dataSource.transaction(async (m) => {
      const rows: any[] = returnedRows(
        await m.query(
          `UPDATE nphies_messages
            SET state = $3, transport_outcome = $4, response_code = $5, next_attempt_at = $6, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND state = 'SENDING'
        RETURNING correlation_id`,
          [
            messageId,
            tenantId,
            to,
            transportOutcome,
            responseCode,
            to === 'OUTCOME_UNKNOWN' ? nextAttemptAt : null,
          ],
        ),
      );
      if (rows.length === 0) {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.MESSAGE_STATE,
          'The message is no longer SENDING.',
        );
      }
      if (responseBytes && responseBytes.length > 0) {
        // One RESPONSE evidence row per message (unique): the first answer is the record, later ones add nothing.
        await m.query(
          `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
           VALUES ($1, $2, 'RESPONSE', $3, $4, $5) ON CONFLICT (message_id, kind) DO NOTHING`,
          [
            tenantId,
            messageId,
            responseEnc,
            responseBytes.length,
            sha256Hex(responseBytes),
          ],
        );
      }
      await this.appendEvent(
        m,
        tenantId,
        messageId,
        'SENDING',
        to,
        reason,
        'worker',
        rows[0].correlation_id,
      );
    });
    return to;
  }

  /**
   * A refusal before connecting is an EVENT, not a state: the message keeps its state and its resend budget.
   */
  async recordRefusal(
    tenantId: string,
    messageId: string,
    refusal: RefusalEvent['reason'],
  ): Promise<void> {
    await this.dataSource.transaction(async (m) => {
      const msg = await m.findOne(NphiesMessage, {
        where: { id: messageId, tenantId },
      });
      if (!msg) return;
      await this.appendEvent(
        m,
        tenantId,
        messageId,
        msg.state as MessageState,
        msg.state as MessageState,
        refusal,
        'worker',
        msg.correlationId,
      );
    });
  }

  /** OUTCOME_UNKNOWN -> STALLED when the bound is spent. Never regenerates anything. */
  async markStalled(
    tenantId: string,
    messageId: string,
    reason: string,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (m) => {
      const rows: any[] = returnedRows(
        await m.query(
          `UPDATE nphies_messages SET state = 'STALLED', next_attempt_at = NULL, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND state = 'OUTCOME_UNKNOWN' RETURNING correlation_id`,
          [messageId, tenantId],
        ),
      );
      if (rows.length === 0) return false;
      await this.appendEvent(
        m,
        tenantId,
        messageId,
        'OUTCOME_UNKNOWN',
        'STALLED',
        reason,
        'system',
        rows[0].correlation_id,
      );
      return true;
    });
  }

  /** Crash recovery: a SENDING row older than `olderThan` becomes OUTCOME_UNKNOWN (the bytes were frozen; resend them). */
  async recoverStuckSending(
    olderThan: Date,
    backoffUntil: Date,
  ): Promise<number> {
    const rows: any[] = returnedRows(
      await this.dataSource.query(
        `UPDATE nphies_messages
          SET state = 'OUTCOME_UNKNOWN', transport_outcome = 'NO_RESPONSE', next_attempt_at = $2, updated_at = now()
        WHERE state = 'SENDING' AND direction = 'OUTBOUND' AND last_attempt_at < $1
      RETURNING id, "tenantId", correlation_id`,
        [olderThan, backoffUntil],
      ),
    );
    for (const r of rows) {
      await this.dataSource.transaction((m) =>
        this.appendEvent(
          m,
          r.tenantId,
          r.id,
          'SENDING',
          'OUTCOME_UNKNOWN',
          'STUCK_SENDING_RECOVERED',
          'system',
          r.correlation_id,
        ),
      );
    }
    return rows.length;
  }

  /** The message age at a resend, in whole seconds (R-33), taken from `created_at`. */
  async messageAgeSeconds(
    tenantId: string,
    messageId: string,
    now: Date = new Date(),
  ): Promise<number> {
    const m = await this.dataSource
      .getRepository(NphiesMessage)
      .findOne({ where: { id: messageId, tenantId } });
    if (!m) return 0;
    return Math.max(
      0,
      Math.floor((now.getTime() - m.createdAt.getTime()) / 1000),
    );
  }

  async get(
    tenantId: string,
    messageId: string,
  ): Promise<NphiesMessage | null> {
    return this.dataSource
      .getRepository(NphiesMessage)
      .findOne({ where: { id: messageId, tenantId } });
  }

  private findByBundle(
    m: EntityManager,
    tenantId: string,
    environment: string,
    bundleId: string,
  ) {
    return m.findOne(NphiesMessage, {
      where: { tenantId, environment, bundleId },
    });
  }

  private async appendEvent(
    m: EntityManager,
    tenantId: string,
    messageId: string,
    from: MessageState | null,
    to: MessageState | null,
    reason: string | null,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (from && to && from !== to && !LEGAL_TRANSITIONS[from].includes(to)) {
      throw new Error(`Illegal NPHIES message transition ${from} -> ${to}`);
    }
    // Raw insert: the entity declares tenantId both as a column and as a join column, which the ORM leaves null.
    await m.query(
      `INSERT INTO nphies_message_events ("tenantId", message_id, from_state, to_state, reason_code, actor, correlation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, messageId, from, to, reason, actor, correlationId],
    );
  }
}
