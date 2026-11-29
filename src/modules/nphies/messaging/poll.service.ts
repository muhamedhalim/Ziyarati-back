import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { MetricsService } from '../../../metrics/metrics.service';
import { JOB, QUEUE } from '../../../queue/queue.constants';
import {
  SIMULATED_DESTINATION_ENDPOINT,
  SIMULATED_SOURCE_ENDPOINT,
} from '../coverage/eligibility.service';
import { PollInputs, buildTaskRequest } from '../fhir/builders/task.builder';
import {
  ContractUnavailableError,
  NPHIES_EVENTS,
  usable,
} from '../fhir/nphies-contract.v2_7';
import { SerializationError } from '../fhir/serialization';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { NphiesInboundService } from './nphies-inbound.service';
import {
  NphiesLedgerService,
  deterministicGuid,
  returnedRows,
} from './nphies-ledger.service';
import { NphiesTransmitService } from './nphies-transmit.service';

type Json = Record<string, any>;
type Env = 'simulated' | 'oba' | 'production';

export type PollTrigger = 'SCHEDULED' | 'MANUAL' | 'TAG_QUEUED_MESSAGES';

export type PollRunResult =
  | 'OK'
  | 'NO_RESPONSE'
  | 'HELD'
  | 'ERROR'
  | 'DISABLED'
  | 'REFUSED_UNCONFIRMED'
  | 'SKIPPED_LOCKED';

export interface PollRunReport {
  runId: string;
  result: PollRunResult;
  messagesReceived: number;
  applied: number;
  quarantined: number;
}

export interface PollRunOptions {
  inputs?: PollInputs;
  /** A focused poll: the business identifier of the claim or authorization whose answer is awaited. */
  focus?: { system: string; value: string };
}

/**
 * Planning values, NOT NPHIES limits (T147 records them, T148 aligns them when OQ-NET-05 is answered): the manual
 * "check now" is limited per clinic to this many runs inside this window.
 */
export const MANUAL_POLL_LIMIT = 5;
export const MANUAL_POLL_WINDOW_MINUTES = 10;
/** The default `count` of a scheduled poll. NPHIES allows at most 100; the default is 1 (V2.7 §6.3.4.1). */
export const DEFAULT_POLL_COUNT = 10;

/** The licence the simulated NPHIES answers to. A real value is unknown (OQ-ID-01); outside the simulator no poll is built. */
export const SIMULATED_POLL_DESTINATION_LICENCE = 'SYNTH-NPHIES-LICENCE';
export const SIMULATED_POLL_RUN_SYSTEM = 'urn:ziyarati:simulated:poll-run';

/**
 * Poll (spec 020, tasks T143, T144; V2.7 §6.3.4.1, §6.3.6-6.3.7; research R-08). One run = one poll Task for ONE provider
 * profile: build it (include OR exclude types, count, period, optional focus), freeze it in the ledger, transmit it, and hand
 * every message of the poll response to the inbound dispatcher. A run is recorded in the PHI-free `nphies_poll_runs`
 * (trigger, the filters, counts, a result; never a payload).
 *
 * The cross-instance lock per profile is held by the caller (the worker processor), so two concurrent runs for one profile
 * give one run and one skipped run. Nothing here regenerates a message, and a poll that gets no answer is never "resent as a
 * new poll": the next scheduled run is a new poll. Outside the simulator the poll builder is refused (the Task literals are
 * unresolved, MISS-02), so no poll leaves the process.
 */
@Injectable()
export class PollService {
  private readonly logger = new Logger('NphiesPoll');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly transmit: NphiesTransmitService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly inbound: NphiesInboundService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  /** The run body. The caller holds the per-profile lock. */
  async run(
    tenantId: string,
    providerProfileId: string,
    trigger: PollTrigger,
    options: PollRunOptions = {},
    now: Date = new Date(),
  ): Promise<PollRunReport> {
    const runId = await this.startRun(
      tenantId,
      providerProfileId,
      trigger,
      options,
      now,
    );
    const finish = async (
      result: PollRunResult,
      counts: { received: number; applied: number; quarantined: number } = {
        received: 0,
        applied: 0,
        quarantined: 0,
      },
    ): Promise<PollRunReport> => {
      await this.dataSource.query(
        `UPDATE nphies_poll_runs SET finished_at = now(), messages_received = $3, result = $4
          WHERE id = $1 AND "tenantId" = $2`,
        [runId, tenantId, counts.received, result],
      );
      this.metrics?.recordNphiesPollRun(result);
      this.logger.log(
        JSON.stringify({ runId, trigger, result, received: counts.received }),
      );
      return {
        runId,
        result,
        messagesReceived: counts.received,
        applied: counts.applied,
        quarantined: counts.quarantined,
      };
    };

    const gateway = this.gateways.resolve();
    if (!gateway) return finish('DISABLED');
    const env = gateway.environment as Env;
    const [profile] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_provider_profiles WHERE id = $1 AND "tenantId" = $2`,
      [providerProfileId, tenantId],
    );
    if (!profile) return finish('ERROR');

    let built;
    try {
      built = buildTaskRequest({
        environment: env,
        code: 'poll',
        senderLicence: profile.licence_value,
        payerLicence: SIMULATED_POLL_DESTINATION_LICENCE,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        ...(options.focus ? { focusIdentifier: options.focus } : {}),
        poll: options.inputs ?? { count: DEFAULT_POLL_COUNT },
        ids: this.idsFor(tenantId, runId),
        timestamp: now,
      });
    } catch (e) {
      if (e instanceof ContractUnavailableError)
        return finish('REFUSED_UNCONFIRMED');
      if (e instanceof SerializationError) return finish('ERROR');
      throw e;
    }

    const created = await this.ledger.createOutbound({
      tenantId,
      providerProfileId,
      environment: env,
      eventCode: usable(NPHIES_EVENTS.POLL_REQUEST, env),
      bundle: built.bundle,
      bytes: built.bytes,
      bundleId: built.bundleId,
      messageHeaderId: built.messageHeaderId,
      focalIdentifierSystem: SIMULATED_POLL_RUN_SYSTEM,
      focalIdentifierValue: runId,
      correlationId: runId,
    });
    const outcome = await this.transmit.transmit(
      tenantId,
      created.message.id,
      now,
    );
    if (outcome.result === 'HELD') return finish('HELD');
    if (outcome.result !== 'SENT') return finish('NO_RESPONSE');

    const message = await this.ledger.get(tenantId, created.message.id);
    if (
      !message ||
      message.state !== 'DELIVERED' ||
      message.responseCode !== 'ok'
    ) {
      return finish(
        message?.state === 'OUTCOME_UNKNOWN' ? 'NO_RESPONSE' : 'ERROR',
      );
    }
    const body = await this.ledger.loadResponseBytes(tenantId, message.id);
    if (!body) return finish('ERROR');

    const counts = { received: 0, applied: 0, quarantined: 0 };
    for (const inner of this.innerMessages(body)) {
      counts.received += 1;
      const r = await this.inbound.dispatch(
        tenantId,
        providerProfileId,
        env,
        inner,
      );
      if (r.result === 'QUARANTINED') counts.quarantined += 1;
      else if (r.result === 'APPLIED' || r.result === 'DUPLICATE')
        counts.applied += 1;
    }
    return finish('OK', counts);
  }

  /** A run that found the profile lock held: recorded, so a concurrent run is visible and never silent. */
  async recordSkipped(
    tenantId: string,
    providerProfileId: string,
    trigger: PollTrigger,
    options: PollRunOptions = {},
    now: Date = new Date(),
  ): Promise<PollRunReport> {
    const runId = await this.startRun(
      tenantId,
      providerProfileId,
      trigger,
      options,
      now,
    );
    await this.dataSource.query(
      `UPDATE nphies_poll_runs SET finished_at = now(), result = 'SKIPPED_LOCKED' WHERE id = $1 AND "tenantId" = $2`,
      [runId, tenantId],
    );
    this.metrics?.recordNphiesPollRun('SKIPPED_LOCKED');
    return {
      runId,
      result: 'SKIPPED_LOCKED',
      messagesReceived: 0,
      applied: 0,
      quarantined: 0,
    };
  }

  /** The message bundles carried by a poll response (the simulator's shape: each is an entry of the poll-response). */
  innerMessages(pollResponse: Buffer): Buffer[] {
    let doc: Json;
    try {
      doc = JSON.parse(pollResponse.toString('utf8'));
    } catch {
      return [];
    }
    return (Array.isArray(doc.entry) ? doc.entry : [])
      .map((e: Json) => e?.resource)
      .filter((r: Json) => r?.resourceType === 'Bundle' && r.type === 'message')
      .map((r: Json) => Buffer.from(JSON.stringify(r), 'utf8'));
  }

  // --- scheduling ----------------------------------------------------------------------------------------------------

  /**
   * The fan-out: one `nphies.poll.run` outbox job per ACTIVE provider profile of an active tenant (page by page, never one
   * unbounded read). The dedupe key carries the slot, so a repeated tick enqueues nothing new.
   */
  async enqueueScheduledRuns(
    tenantIds: string[],
    slot: string,
  ): Promise<number> {
    let queued = 0;
    for (const tenantId of tenantIds) {
      const profiles: Array<{ id: string }> = await this.dataSource.query(
        `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1 AND status = 'ACTIVE'`,
        [tenantId],
      );
      for (const p of profiles) {
        queued += await this.enqueueRun(
          tenantId,
          p.id,
          'SCHEDULED',
          `s${slot}`,
        );
      }
    }
    return queued;
  }

  /** `TAG_QUEUED_MESSAGES`: a response said messages are waiting. At most one such run per profile per minute. */
  async enqueueTagTriggered(
    tenantId: string,
    providerProfileId: string,
    now: Date = new Date(),
  ): Promise<number> {
    return this.enqueueRun(
      tenantId,
      providerProfileId,
      'TAG_QUEUED_MESSAGES',
      `t${Math.floor(now.getTime() / 60_000)}`,
    );
  }

  /** Manual "check now" (T144): rate limited per clinic; returns after queueing. */
  async enqueueManual(
    tenantId: string,
    providerProfileId: string,
    now: Date = new Date(),
  ): Promise<{ queued: boolean }> {
    if (!isUuid(providerProfileId)) throw this.notFound();
    const [profile] = await this.dataSource.query(
      `SELECT 1 FROM nphies_provider_profiles WHERE id = $1 AND "tenantId" = $2`,
      [providerProfileId, tenantId],
    );
    if (!profile) throw this.notFound();
    const [recent] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM outbox_jobs
        WHERE queue = $1 AND job_name = $2 AND payload->>'tenantId' = $3 AND payload->>'trigger' = 'MANUAL'
          AND created_at > $4::timestamptz - ($5 || ' minutes')::interval`,
      [
        QUEUE.NPHIES_POLL,
        JOB.NPHIES_POLL_RUN,
        tenantId,
        now,
        String(MANUAL_POLL_WINDOW_MINUTES),
      ],
    );
    if (recent.n >= MANUAL_POLL_LIMIT) {
      throw nphiesError(
        ErrorCode.RATE_LIMITED,
        NPHIES_REASON.POLL_RATE_LIMITED,
        'Too many manual checks. Try again later.',
        {},
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const queued = await this.enqueueRun(
      tenantId,
      providerProfileId,
      'MANUAL',
      `m${now.getTime()}`,
    );
    return { queued: queued > 0 };
  }

  /** A focused poll for one subject (resolution of an unknown or STALLED message, T150). */
  async enqueueFocused(
    tenantId: string,
    providerProfileId: string,
    focus: { system: string; value: string },
    now: Date = new Date(),
  ): Promise<number> {
    return this.enqueueRun(
      tenantId,
      providerProfileId,
      'MANUAL',
      `f${now.getTime()}`,
      focus,
    );
  }

  private async enqueueRun(
    tenantId: string,
    profileId: string,
    trigger: PollTrigger,
    slot: string,
    focus?: { system: string; value: string },
  ): Promise<number> {
    const rows = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `INSERT INTO outbox_jobs (queue, job_name, dedupe_key, payload)
         VALUES ($1, $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
        [
          QUEUE.NPHIES_POLL,
          JOB.NPHIES_POLL_RUN,
          `nphies-poll-${profileId}-${slot}`,
          // identifiers only (XCVIII): no PHI, no FHIR. A focus is a business identifier of a claim or authorization.
          JSON.stringify({
            tenantId,
            profileId,
            trigger,
            ...(focus
              ? { focusSystem: focus.system, focusValue: focus.value }
              : {}),
          }),
        ],
      ),
    );
    return rows.length;
  }

  // --- internals -----------------------------------------------------------------------------------------------------

  private async startRun(
    tenantId: string,
    providerProfileId: string,
    trigger: PollTrigger,
    options: PollRunOptions,
    now: Date,
  ): Promise<string> {
    const rows = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `INSERT INTO nphies_poll_runs ("tenantId", provider_profile_id, trigger_kind, filters, started_at)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [
          tenantId,
          providerProfileId,
          trigger,
          // the filters only: message types, count, period, and whether a focus was used (never its value)
          JSON.stringify({
            ...(options.inputs ?? {}),
            focused: Boolean(options.focus),
          }),
          now,
        ],
      ),
    );
    return rows[0].id;
  }

  private idsFor(tenantId: string, runId: string) {
    const ids = (suffix: string) =>
      deterministicGuid(tenantId, `poll:${runId}:${suffix}`);
    return {
      bundleId: ids('bundle'),
      messageHeaderId: ids('header'),
      taskId: ids('task'),
      providerId: ids('provider'),
      insurerId: ids('insurer'),
    };
  }

  private notFound() {
    return nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.PROFILE_NOT_FOUND,
      'Provider profile not found.',
    );
  }
}
