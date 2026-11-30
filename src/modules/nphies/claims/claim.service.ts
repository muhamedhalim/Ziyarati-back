import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { InsuranceCoverage } from '../../../entities/Nphies/InsuranceCoverage';
import { NphiesClaim } from '../../../entities/Nphies/NphiesClaim';
import { NphiesMessage } from '../../../entities/Nphies/NphiesMessage';
import { Customer } from '../../../entities/CRM/Customer';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NphiesProviderProfileService } from '../config/provider-profile.service';
import {
  SIMULATED_DESTINATION_ENDPOINT,
  SIMULATED_SOURCE_ENDPOINT,
} from '../coverage/eligibility.service';
import {
  ClaimType,
  ClaimTypeRefusedError,
  assertClaimTypeAllowed,
} from '../fhir/claim-types';
import {
  ClaimRequestInput,
  buildClaimRequest,
} from '../fhir/builders/claim.builder';
import { buildTaskRequest } from '../fhir/builders/task.builder';
import {
  ContractUnavailableError,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_EVENTS,
  usable,
} from '../fhir/nphies-contract.v2_7';
import { parseClaimResponse } from '../fhir/parsers/claim-response.parser';
import {
  TaskOutcome,
  parseTaskResponse,
} from '../fhir/parsers/task-response.parser';
import { SerializationError } from '../fhir/serialization';
import { SIMULATED_TASK_ERROR_CODES } from '../fhir/simulated-response-codes';
import { processInbound } from '../fhir/validators/inbound.validator';
import { NphiesInboundMatcherService } from '../messaging/inbound-matcher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
  returnedRows,
  sha256Hex,
} from '../messaging/nphies-ledger.service';
import { NphiesTransactionPreconditions } from '../messaging/transaction-preconditions';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import {
  AdjudicationService,
  TaxReconciliationRow,
} from './adjudication.service';
import {
  CLAIM_FINAL_OR_LATER_STATES,
  ClaimDeriveFacts,
  ClaimDisplayState,
  ClaimStatus,
  claimDisplayState,
  deriveClaimStatus,
} from './claim-status';
import {
  ClaimSnapshot,
  ClaimSnapshotRequest,
  ClaimSnapshotService,
} from './claim-snapshot.service';

/** Audit actions (additive, Principle XX). Identifiers and statuses only: no member id, identity number or payload. */
export const NPHIES_CLAIM_AUDIT = {
  CREATED: 'nphies.claim.create',
  SUBMITTED: 'nphies.claim.submit',
  FOLLOW_UP: 'nphies.claim.follow-up',
  CANCEL_REQUESTED: 'nphies.claim.cancel',
  STATUS_CHECK_REQUESTED: 'nphies.claim.status-check',
} as const;

export interface CreateClaimInput {
  appointmentId: string;
  coverageId: string;
  claimType: string;
  /** A subset of the appointment's services; every service when omitted. */
  appointmentServiceIds?: string[];
  diagnosisCodeIds?: string[];
  practitionerIdentityIds?: string[];
  /** Prior authorizations this claim refers to (`Claim.insurance.preAuthRef[]`). */
  authorizationIds?: string[];
  accident?: { type: 'WPA' | 'MVA'; date: string };
  /** Decision D-EMER-01: Professional only; no coded emergency field exists. */
  emergency?: {
    encounterStart: string;
    triageDate: string;
    emergencyServiceStart: string;
  };
}

export interface FollowUpClaimInput {
  /** The services added after the original claim: required, none of them already on a live claim. */
  appointmentServiceIds: string[];
  diagnosisCodeIds?: string[];
  practitionerIdentityIds?: string[];
}

export interface ClaimItemView {
  sequence: number;
  code: string;
  quantity: number;
  unitPrice: number;
  factor: number;
  tax: number;
  net: number;
  currency: string;
  patientShareCollected: number;
  /** What the payer approved for this line, per category; separate from the claimed figures above. */
  approved: Record<string, { amount: number | null; value: number | null }>;
}

export interface ClaimAdjudicationView {
  id: string;
  receivedAt: Date;
  processingOutcome: string;
  decision: string | null;
  decisionCode: string | null;
  reissueReason: string | null;
  rejectionCategories: string[];
  errorCodes: string[];
  incompleteResponse: boolean;
  totals: unknown;
}

export interface ClaimView {
  id: string;
  appointmentId: string | null;
  customerId: string;
  coverageId: string;
  payerId: string;
  environment: string;
  claimType: string;
  identifierValue: string;
  episodeIdentifier: string;
  relatedClaimId: string | null;
  preAuthRefs: string[];
  totalNet: number;
  currency: string;
  status: ClaimStatus;
  displayState: ClaimDisplayState;
  /** From `adjudication_decision` of the speaking adjudication only; null while queued, partial or incomplete. */
  decision: string | null;
  processingOutcome: string | null;
  /** The response carried the large-claim tag: validation and the outcome arrive later by poll (T124). */
  largeClaim: boolean;
  items: ClaimItemView[];
  adjudication: ClaimAdjudicationView | null;
  taxReconciliation: TaxReconciliationRow[];
  messageState: string | null;
  cancelState: string | null;
  errorCodes: string[];
  createdAt: Date;
}

export type ClaimInboundResult =
  | { result: 'APPLIED'; claimId: string }
  | { result: 'UNMATCHED' | 'INVALID' | 'IGNORED' };

const invalid = (message: string) =>
  nphiesError(ErrorCode.BAD_REQUEST, NPHIES_REASON.CLAIM_INVALID, message);
const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.CLAIM_NOT_FOUND,
    'Claim not found.',
  );
const stateConflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.CLAIM_STATE,
    message,
    {},
    HttpStatus.CONFLICT,
  );
/** Decision D-PS-01 (OD-05, T122): a dedicated refusal that creates no message and no row. */
const patientShareGate = () =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.CLAIM_PATIENT_SHARE_GATE,
    'Insured-visit claims are not sent outside the simulator until the patient-share decision (G-LXXXI) is closed.',
    {},
    HttpStatus.CONFLICT,
  );

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A claim in one of these states no longer holds its services: a new claim for them is allowed. */
const SERVICES_RELEASED_STATES = ['DRAFT', 'CANCELLED', 'NULLIFIED'];

type Json = Record<string, any>;

/**
 * Claims (spec 020, tasks T121, T122, T124, T126, T128; data-model D3/S3 revision 2; V2.7 §6.3, §7.4.1, §7.4.2, §7.6).
 *
 *   create     -> a DRAFT claim frozen from the appointment (`ClaimSnapshotService`): coded services, prices, diagnoses, care
 *                 team, encounter, coverage, payer. Idempotent per Idempotency-Key. Refused BEFORE anything is written for an
 *                 excluded claim type, outside the simulator (D-PS-01), or when a live claim already holds the services.
 *   submit     -> ONE transaction: the snapshot hash, the message (bytes, ids, outbox) and the DRAFT -> SUBMITTED change. A
 *                 second submit returns the same claim and never a second message; the unique `Claim.identifier` and the
 *                 deterministic Bundle ids make a concurrent second submit the same row.
 *   follow-up  -> a NEW claim for services added later, with the SAME episode identifier. Only after the original is
 *                 ADJUDICATED with processing outcome `complete`; the original is never touched.
 *   cancel     -> a cancel Task focused on the claim's business identifier; the outcome comes only from the parsed Task. No
 *                 nullify (T127). The cancelled original stays readable.
 *   worker     -> `NphiesTransmitService` sends the exact bytes; this service only READS the outcome and mirrors it.
 *
 * The status is DERIVED from the ledger (`deriveClaimStatus`); a decision comes only from `adjudication_decision`. An
 * invoice status never changes a claim and a claim never changes an invoice (this service touches no invoice or payment).
 * Every query names the tenant, and a foreign id is a 404.
 */
@Injectable()
export class ClaimService {
  private readonly logger = new Logger('NphiesClaim');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly profiles: NphiesProviderProfileService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly preconditions: NphiesTransactionPreconditions,
    private readonly matcher: NphiesInboundMatcherService,
    private readonly snapshots: ClaimSnapshotService,
    private readonly adjudications: AdjudicationService,
    private readonly audit: ActivityAuditService,
  ) {}

  // --- create --------------------------------------------------------------------------------------------------------

  async create(
    tenantId: string,
    actorUserId: string | null,
    input: CreateClaimInput,
    idempotencyKey: string,
  ): Promise<{ claim: ClaimView; created: boolean }> {
    const claimType = this.claimTypeOrRefuse(input.claimType);
    const environment = this.environmentOrRefuse();
    if (input.emergency && claimType !== 'PROFESSIONAL') {
      throw invalid(
        'An emergency encounter is accepted only on a Professional claim (D-EMER-01).',
      );
    }
    const preAuthRefs = await this.authorizationRefs(
      tenantId,
      input.authorizationIds,
    );
    const request: ClaimSnapshotRequest = {
      appointmentId: input.appointmentId,
      claimType,
      coverageId: input.coverageId,
      appointmentServiceIds: input.appointmentServiceIds,
      diagnosisCodeIds: input.diagnosisCodeIds,
      practitionerIdentityIds: input.practitionerIdentityIds,
      preAuthRefs: preAuthRefs.refs,
      accident: input.accident ?? null,
      emergency: input.emergency ?? null,
    };
    return this.createDraft(
      tenantId,
      actorUserId,
      environment,
      request,
      idempotencyKey,
      preAuthRefs.customerId,
      null,
    );
  }

  private async createDraft(
    tenantId: string,
    actorUserId: string | null,
    environment: 'simulated' | 'oba' | 'production',
    request: ClaimSnapshotRequest,
    idempotencyKey: string,
    authorizationCustomerId: string | null,
    related: { id: string; episodeIdentifier: string } | null,
  ): Promise<{ claim: ClaimView; created: boolean }> {
    const snapshot = await this.snapshots.build(tenantId, request);
    if (
      authorizationCustomerId &&
      authorizationCustomerId !== snapshot.customerId
    ) {
      throw invalid('An authorization belongs to another patient.');
    }
    const profile = await this.profiles.resolveForBranch(
      tenantId,
      environment,
      snapshot.branchId,
    );
    await this.assertPayerLinked(
      tenantId,
      profile.id,
      snapshot.payerId,
      environment,
    );

    const identifierSystem = usable(
      NPHIES_CLAIM_ELEMENTS.CLAIM_IDENTIFIER_SYSTEM,
      environment,
    );
    const identifierValue = this.identifierFor(
      tenantId,
      'CL',
      `claim:${idempotencyKey}`,
    );
    const existing = await this.findByIdentifier(
      tenantId,
      environment,
      identifierSystem,
      identifierValue,
    );
    if (existing) {
      const same =
        existing.appointmentId === snapshot.appointmentId &&
        existing.coverageId === snapshot.coverageId &&
        existing.claimType === snapshot.claimType &&
        (existing.relatedClaimId ?? null) === (related?.id ?? null);
      if (!same) {
        throw stateConflict(
          'The Idempotency-Key was already used for a different claim.',
        );
      }
      return { claim: await this.toView(existing), created: false };
    }

    await this.assertServicesFree(tenantId, snapshot, related === null);

    const episodeIdentifier =
      related?.episodeIdentifier ??
      this.identifierFor(tenantId, 'EP', `episode:${snapshot.appointmentId}`);
    const invoiceIdentifier = this.identifierFor(
      tenantId,
      'PINV',
      `patient-invoice:${identifierValue}`,
    );
    const encounter = snapshot.emergency
      ? {
          kind: 'EMERGENCY',
          periodStart: snapshot.emergency.encounterStart,
          triageDate: snapshot.emergency.triageDate,
          emergencyServiceStart: snapshot.emergency.emergencyServiceStart,
        }
      : {
          kind: 'AMBULATORY',
          periodStart: `${snapshot.serviceDate}T00:00:00Z`,
        };

    let rowId: string;
    try {
      rowId = await this.dataSource.transaction(async (m) => {
        const [row] = returnedRows<{ id: string }>(
          await m.query(
            `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id, appointment_id,
                environment, claim_type, identifier_system, identifier_value, episode_identifier, pre_auth_refs, related_claim_id,
                related_relationship, total_net, currency, encounter, care_team, accident_type, accident_date, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20, $21, 'DRAFT')
             RETURNING id`,
            [
              tenantId,
              snapshot.branchId,
              profile.id,
              snapshot.customerId,
              snapshot.coverageId,
              snapshot.payerId,
              snapshot.appointmentId,
              environment,
              snapshot.claimType,
              identifierSystem,
              identifierValue,
              episodeIdentifier,
              snapshot.preAuthRefs,
              related?.id ?? null,
              related ? 'prior' : null,
              snapshot.totalNet,
              snapshot.currency,
              JSON.stringify(encounter),
              JSON.stringify(snapshot.careTeam),
              snapshot.accident?.type ?? null,
              snapshot.accident?.date ?? null,
            ],
          ),
        );
        await this.snapshots.persistItems(
          m,
          tenantId,
          row.id,
          snapshot,
          invoiceIdentifier,
        );
        return row.id;
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        const winner = await this.findByIdentifier(
          tenantId,
          environment,
          identifierSystem,
          identifierValue,
        );
        if (winner) return { claim: await this.toView(winner), created: false };
      }
      throw e;
    }
    await this.audit.record({
      tenantId,
      action: related
        ? NPHIES_CLAIM_AUDIT.FOLLOW_UP
        : NPHIES_CLAIM_AUDIT.CREATED,
      entityType: 'NphiesClaim',
      entityId: rowId,
      actorUserId,
      branchId: snapshot.branchId,
      after: {
        claimType: snapshot.claimType,
        environment,
        items: snapshot.items.length,
        relatedClaimId: related?.id ?? null,
      },
    });
    return {
      claim: await this.toView(await this.load(tenantId, rowId)),
      created: true,
    };
  }

  // --- submit --------------------------------------------------------------------------------------------------------

  /** Idempotent: a claim that already left DRAFT is returned as it is, and no second message is created. */
  async submit(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    now: Date = new Date(),
  ): Promise<{ claim: ClaimView; submitted: boolean }> {
    const row = await this.load(tenantId, id);
    if (row.status !== 'DRAFT') {
      return { claim: await this.get(tenantId, id), submitted: false };
    }
    const environment = this.environmentOrRefuse();
    if (row.environment !== environment) {
      throw stateConflict(
        'The claim belongs to another NPHIES environment than this process.',
      );
    }
    this.claimTypeOrRefuse(row.claimType);

    if (row.relatedClaimId) {
      await this.refresh(tenantId, row.relatedClaimId);
      await this.preconditions.assertAllowed(tenantId, 'FOLLOW_UP_CLAIM', {
        environment,
        claimId: row.relatedClaimId,
      });
    } else {
      await this.preconditions.assertAllowed(tenantId, 'NEW_CLAIM', {
        environment,
        appointmentId: row.appointmentId,
        claimType: row.claimType,
      });
      await this.assertNoOtherLiveClaim(tenantId, row);
    }

    const built = await this.buildRequest(tenantId, row, environment, now);
    let changed = false;
    try {
      await this.dataSource.transaction(async (m) => {
        await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `nphies-claim-submit:${row.id}`,
        ]);
        const [cur] = await m.query(
          `SELECT status FROM nphies_claims WHERE id = $1 AND "tenantId" = $2 FOR UPDATE`,
          [row.id, tenantId],
        );
        if (!cur || cur.status !== 'DRAFT') return;
        const hash = await this.snapshots.hashOf(m, tenantId, row.id);
        const outcome = await this.ledger.createOutbound({
          tenantId,
          providerProfileId: row.providerProfileId,
          environment,
          eventCode: usable(NPHIES_EVENTS.CLAIM_REQUEST, environment),
          bundle: built.bundle,
          bytes: built.bytes,
          bundleId: built.bundleId,
          messageHeaderId: built.messageHeaderId,
          focalIdentifierSystem: row.identifierSystem,
          focalIdentifierValue: row.identifierValue,
          correlationId: row.id,
          createdByUserId: actorUserId,
          manager: m,
        });
        const updated = returnedRows<{ id: string }>(
          await m.query(
            `UPDATE nphies_claims
                SET status = 'SUBMITTED', outbound_message_id = $3, snapshot_built_at = now(), snapshot_sha256 = $4, updated_at = now()
              WHERE id = $1 AND "tenantId" = $2 AND status = 'DRAFT'
            RETURNING id`,
            [row.id, tenantId, outcome.message.id, hash],
          ),
        );
        changed = updated.length > 0;
      });
    } catch (e) {
      throw this.buildError(e);
    }
    if (changed) {
      await this.audit.record({
        tenantId,
        action: NPHIES_CLAIM_AUDIT.SUBMITTED,
        entityType: 'NphiesClaim',
        entityId: row.id,
        actorUserId,
        branchId: row.branchId,
        after: { environment, relatedClaimId: row.relatedClaimId },
      });
    }
    await this.refresh(tenantId, row.id);
    return {
      claim: await this.toView(await this.load(tenantId, row.id)),
      submitted: changed,
    };
  }

  // --- follow-up -----------------------------------------------------------------------------------------------------

  /**
   * Services added AFTER a complete claim go into a NEW claim with the same `episode_identifier` (V2.7 §7.4.1). The
   * original is never edited. Refused with 409 unless the original is ADJUDICATED with processing outcome `complete`, and
   * while any message of it is unsettled; no message is created in that case.
   */
  async followUp(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    input: FollowUpClaimInput,
    idempotencyKey: string,
  ): Promise<{ claim: ClaimView; created: boolean }> {
    const environment = this.environmentOrRefuse();
    await this.refresh(tenantId, id);
    const original = await this.load(tenantId, id);
    if (original.appointmentId === null) {
      throw stateConflict('The claim has no appointment to follow up.');
    }
    const identifierSystem = usable(
      NPHIES_CLAIM_ELEMENTS.CLAIM_IDENTIFIER_SYSTEM,
      environment,
    );
    const already = await this.findByIdentifier(
      tenantId,
      environment,
      identifierSystem,
      this.identifierFor(tenantId, 'CL', `claim:${idempotencyKey}`),
    );
    if (!already) {
      await this.preconditions.assertAllowed(tenantId, 'FOLLOW_UP_CLAIM', {
        environment,
        claimId: original.id,
      });
    }
    if (
      !Array.isArray(input.appointmentServiceIds) ||
      input.appointmentServiceIds.length === 0
    ) {
      throw invalid('A follow-up needs the services it adds.');
    }
    const request: ClaimSnapshotRequest = {
      appointmentId: original.appointmentId,
      claimType: original.claimType as ClaimType,
      coverageId: original.coverageId,
      appointmentServiceIds: input.appointmentServiceIds,
      diagnosisCodeIds: input.diagnosisCodeIds,
      practitionerIdentityIds: input.practitionerIdentityIds,
      preAuthRefs: original.preAuthRefs,
    };
    const created = await this.createDraft(
      tenantId,
      actorUserId,
      environment,
      request,
      idempotencyKey,
      null,
      { id: original.id, episodeIdentifier: original.episodeIdentifier },
    );
    const submitted = await this.submit(
      tenantId,
      actorUserId,
      created.claim.id,
    );
    return { claim: submitted.claim, created: created.created };
  }

  // --- cancel --------------------------------------------------------------------------------------------------------

  /**
   * Cancels a claim through a cancel Task whose focus is the claim's business identifier (V2.7 §6.2.9, §7.6). The row is
   * not edited here: the outcome comes only from the parsed Task response, applied by the worker. Nullify is never passed
   * (T127). 409 while the claim has not settled; no message is created in that case.
   */
  async cancel(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ claim: ClaimView; created: boolean }> {
    const environment = this.environmentOrRefuse();
    await this.refresh(tenantId, id);
    const row = await this.load(tenantId, id);
    const ids = (suffix: string) =>
      deterministicGuid(
        tenantId,
        `claim-cancel:${row.id}:${idempotencyKey}:${suffix}`,
      );
    const existing = await this.dataSource
      .getRepository(NphiesMessage)
      .findOne({
        where: {
          tenantId,
          environment: row.environment,
          bundleId: ids('bundle'),
        },
      });
    if (existing) return { claim: await this.toView(row), created: false };

    await this.preconditions.assertAllowed(tenantId, 'CANCEL', {
      environment: row.environment as 'simulated' | 'oba' | 'production',
      claimId: row.id,
    });
    const followUps = await this.dataSource.query(
      `SELECT 1 FROM nphies_claims WHERE "tenantId" = $1 AND related_claim_id = $2 AND status NOT IN ('DRAFT','CANCELLED','NULLIFIED') LIMIT 1`,
      [tenantId, row.id],
    );
    if (followUps.length > 0) {
      throw stateConflict(
        'A follow-up claim refers to this claim. Cancel the follow-up first.',
      );
    }
    if (await this.hasCancelInFlight(tenantId, row)) {
      throw stateConflict('A cancellation of this claim is already in flight.');
    }
    const { senderLicence, payerLicence } = await this.licences(tenantId, row);
    let built;
    try {
      built = buildTaskRequest({
        environment,
        code: 'cancel',
        senderLicence,
        payerLicence,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        focusIdentifier: {
          system: row.identifierSystem,
          value: row.identifierValue,
        },
        ids: {
          bundleId: ids('bundle'),
          messageHeaderId: ids('header'),
          taskId: ids('task'),
          providerId: ids('provider'),
          insurerId: ids('insurer'),
        },
        timestamp: now,
      });
    } catch (e) {
      throw this.buildError(e);
    }
    const outcome = await this.ledger.createOutbound({
      tenantId,
      providerProfileId: row.providerProfileId,
      environment,
      eventCode: usable(NPHIES_EVENTS.CANCEL_REQUEST, environment),
      bundle: built.bundle,
      bytes: built.bytes,
      bundleId: built.bundleId,
      messageHeaderId: built.messageHeaderId,
      focalIdentifierSystem: row.identifierSystem,
      focalIdentifierValue: row.identifierValue,
      correlationId: row.id,
      createdByUserId: actorUserId,
    });
    if (outcome.created) {
      await this.audit.record({
        tenantId,
        action: NPHIES_CLAIM_AUDIT.CANCEL_REQUESTED,
        entityType: 'NphiesClaim',
        entityId: row.id,
        actorUserId,
        branchId: row.branchId,
        after: { environment },
      });
    }
    return {
      claim: await this.get(tenantId, row.id),
      created: outcome.created,
    };
  }

  // --- status check (T149) -------------------------------------------------------------------------------------------

  /**
   * A status Task for a sent claim (V2.7 §6.2.9, §6.4): the answer is read BY CONTENT (the ClaimResponse in it becomes a new
   * adjudication row), never by the HTTP status. A status check is never polled; with no response it is resent EXACTLY
   * (the resend policy), then the message is STALLED. It is the way out of OUTCOME_UNKNOWN and STALLED (R-32), allowed
   * while the claim is unsettled. 409 when nothing was sent, when the claim is cancelled, or when a status check is already
   * in flight.
   */
  async statusCheck(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    now: Date = new Date(),
  ): Promise<{ claim: ClaimView; created: boolean }> {
    const environment = this.environmentOrRefuse();
    await this.refresh(tenantId, id);
    const row = await this.load(tenantId, id);
    if (!row.outboundMessageId) {
      throw stateConflict('The claim has not been sent to NPHIES yet.');
    }
    if (row.status === 'CANCELLED' || row.status === 'NULLIFIED') {
      throw stateConflict('A cancelled claim has no status to check.');
    }
    const inFlight = await this.dataSource.query(
      `SELECT 1 FROM nphies_messages
        WHERE "tenantId" = $1 AND environment = $2 AND direction = 'OUTBOUND' AND event_code = 'status-check'
          AND focal_identifier_system = $3 AND focal_identifier_value = $4
          AND state IN ('READY','SENDING','OUTCOME_UNKNOWN') LIMIT 1`,
      [tenantId, row.environment, row.identifierSystem, row.identifierValue],
    );
    if (inFlight.length > 0) {
      throw stateConflict('A status check of this claim is already in flight.');
    }
    const [{ n }] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM nphies_messages
        WHERE "tenantId" = $1 AND environment = $2 AND direction = 'OUTBOUND' AND event_code = 'status-check'
          AND focal_identifier_system = $3 AND focal_identifier_value = $4`,
      [tenantId, row.environment, row.identifierSystem, row.identifierValue],
    );
    const ids = (suffix: string) =>
      deterministicGuid(tenantId, `claim-status:${row.id}:${n + 1}:${suffix}`);
    const { senderLicence, payerLicence } = await this.licences(tenantId, row);
    let built;
    try {
      built = buildTaskRequest({
        environment,
        code: 'status',
        senderLicence,
        payerLicence,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        focusIdentifier: {
          system: row.identifierSystem,
          value: row.identifierValue,
        },
        ids: {
          bundleId: ids('bundle'),
          messageHeaderId: ids('header'),
          taskId: ids('task'),
          providerId: ids('provider'),
          insurerId: ids('insurer'),
        },
        timestamp: now,
      });
    } catch (e) {
      throw this.buildError(e);
    }
    const outcome = await this.ledger.createOutbound({
      tenantId,
      providerProfileId: row.providerProfileId,
      environment,
      eventCode: usable(NPHIES_EVENTS.STATUS_CHECK, environment),
      bundle: built.bundle,
      bytes: built.bytes,
      bundleId: built.bundleId,
      messageHeaderId: built.messageHeaderId,
      focalIdentifierSystem: row.identifierSystem,
      focalIdentifierValue: row.identifierValue,
      correlationId: row.id,
      createdByUserId: actorUserId,
    });
    if (outcome.created) {
      await this.audit.record({
        tenantId,
        action: NPHIES_CLAIM_AUDIT.STATUS_CHECK_REQUESTED,
        entityType: 'NphiesClaim',
        entityId: row.id,
        actorUserId,
        branchId: row.branchId,
        after: { environment, attempt: n + 1 },
      });
    }
    return {
      claim: await this.get(tenantId, row.id),
      created: outcome.created,
    };
  }

  /**
   * After a status check was transmitted: when its answer carries a ClaimResponse, that content is recorded as a new
   * adjudication of the claim and the status is re-derived. This is what moves a claim out of OUTCOME_UNKNOWN or STALLED.
   * An answer without a ClaimResponse (a Task, an error) changes nothing.
   */
  async applyStatusOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    const message = await this.ledger.get(tenantId, messageId);
    if (
      !message ||
      message.direction !== 'OUTBOUND' ||
      message.eventCode !== 'status-check' ||
      message.state !== 'DELIVERED' ||
      message.responseCode !== 'ok' ||
      !message.focalIdentifierSystem ||
      !message.focalIdentifierValue
    ) {
      return;
    }
    const row = await this.findByIdentifier(
      tenantId,
      message.environment,
      message.focalIdentifierSystem,
      message.focalIdentifierValue,
    );
    if (!row) return;
    const bytes = await this.ledger.loadResponseBytes(tenantId, message.id);
    if (!bytes) return;
    await this.adjudications.recordForClaim(row, message, bytes, false);
    await this.refresh(tenantId, row.id);
  }

  // --- read ----------------------------------------------------------------------------------------------------------

  async get(tenantId: string, id: string): Promise<ClaimView> {
    await this.refresh(tenantId, id);
    return this.toView(await this.load(tenantId, id));
  }

  async list(
    tenantId: string,
    filter: {
      customerId?: string;
      appointmentId?: string;
      status?: string;
      limit?: number;
      offset?: number;
      /** Branch narrowing (MT-CHK007): null or absent is tenant-wide, an array restricts to those branches. */
      branchIds?: string[] | null;
    } = {},
  ): Promise<ClaimView[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    const params: unknown[] = [tenantId];
    let where = `"tenantId" = $1`;
    for (const [col, value] of [
      ['customer_id', filter.customerId],
      ['appointment_id', filter.appointmentId],
    ] as const) {
      if (value) {
        if (!isUuid(value)) return [];
        params.push(value);
        where += ` AND ${col} = $${params.length}`;
      }
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND status = $${params.length}`;
    }
    if (filter.branchIds) {
      params.push(filter.branchIds);
      where += ` AND "branchId" = ANY($${params.length}::uuid[])`;
    }
    params.push(limit, offset);
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `SELECT id FROM nphies_claims WHERE ${where} ORDER BY created_at DESC, id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const out: ClaimView[] = [];
    // The list reads the persisted status (the worker mirrors every outcome); `get` re-derives it from the ledger.
    for (const r of rows)
      out.push(await this.toView(await this.load(tenantId, r.id)));
    return out;
  }

  // --- worker and inbound --------------------------------------------------------------------------------------------

  /** Called by the worker after a transmit: mirrors the outcome on the claim that owns the message. Never throws. */
  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    try {
      const own = await this.dataSource
        .getRepository(NphiesClaim)
        .findOne({ where: { tenantId, outboundMessageId: messageId } });
      if (own) {
        await this.refresh(tenantId, own.id);
        return;
      }
      const message = await this.ledger.get(tenantId, messageId);
      if (
        message?.eventCode === 'cancel-request' &&
        message.focalIdentifierSystem &&
        message.focalIdentifierValue
      ) {
        const target = await this.findByIdentifier(
          tenantId,
          message.environment,
          message.focalIdentifierSystem,
          message.focalIdentifierValue,
        );
        if (target) await this.refresh(tenantId, target.id);
      }
    } catch (e) {
      this.logger.error(
        JSON.stringify({
          messageId,
          event: 'APPLY_FAILED',
          error: (e as Error).name,
        }),
      );
    }
  }

  /**
   * Applies an inbound message that was DELIVERED to this clinic (a poll result): a ClaimResponse that answers a claim of
   * ours (matched by `MessageHeader.response.identifier`, never by a payload identifier alone) or a CommunicationRequest
   * about one. An invalid or unmatched message changes NO state; quarantine is T145, the poll is T143.
   */
  async applyInbound(
    tenantId: string,
    providerProfileId: string,
    environment: 'simulated' | 'oba' | 'production',
    bytes: Buffer,
  ): Promise<ClaimInboundResult> {
    const processed = processInbound(bytes);
    if (processed.status !== 'MAPPED') return { result: 'INVALID' };
    let doc: Json;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      return { result: 'INVALID' };
    }
    const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : [];
    const header: Json = entries[0]?.resource ?? {};
    const resources: Json[] = entries.slice(1).map((e) => e?.resource ?? {});
    const claimResponse = resources.find(
      (r) => r.resourceType === 'ClaimResponse',
    );
    const communicationRequest = resources.find(
      (r) => r.resourceType === 'CommunicationRequest',
    );
    if (
      !GUID_RE.test(String(doc.id ?? '')) ||
      !GUID_RE.test(String(header.id ?? ''))
    ) {
      return { result: 'INVALID' };
    }

    if (claimResponse) {
      const match = await this.matcher.match({
        tenantId,
        providerProfileId,
        environment,
        responseIdentifier:
          typeof header.response?.identifier === 'string'
            ? header.response.identifier
            : null,
      });
      if (match.kind !== 'MATCHED') return { result: 'UNMATCHED' };
      const row = await this.dataSource
        .getRepository(NphiesClaim)
        .findOne({ where: { tenantId, outboundMessageId: match.messageId } });
      if (!row) return { result: 'IGNORED' };
      const outbound = await this.ledger.get(tenantId, match.messageId);
      if (!outbound) return { result: 'IGNORED' };
      await this.adjudications.recordForClaim(row, outbound, bytes, true);
      await this.refresh(tenantId, row.id);
      return { result: 'APPLIED', claimId: row.id };
    }

    if (communicationRequest) {
      const about = Array.isArray(communicationRequest.about)
        ? communicationRequest.about[0]?.identifier
        : null;
      if (!about?.system || !about?.value) return { result: 'UNMATCHED' };
      const row = await this.findByIdentifier(
        tenantId,
        environment,
        String(about.system),
        String(about.value),
      );
      if (!row || row.providerProfileId !== providerProfileId) {
        return { result: 'UNMATCHED' };
      }
      await this.ledger.recordInbound({
        tenantId,
        providerProfileId,
        environment,
        eventCode: String(header.eventCoding?.code ?? 'communication-request'),
        bundleId: doc.id,
        messageHeaderId: header.id,
        responseToMessageId: row.outboundMessageId,
        bytes,
        correlationId: row.id,
        storeEvidence: true,
      });
      await this.refresh(tenantId, row.id);
      return { result: 'APPLIED', claimId: row.id };
    }
    return { result: 'IGNORED' };
  }

  // --- status derivation ---------------------------------------------------------------------------------------------

  /** Recomputes the business status from the ledger facts and records it (compare-and-set; final states are untouched). */
  async refresh(tenantId: string, id: string): Promise<void> {
    const row = await this.load(tenantId, id);
    if (!row.outboundMessageId) return;
    if (CLAIM_FINAL_OR_LATER_STATES.includes(row.status)) return;
    const message = await this.ledger.get(tenantId, row.outboundMessageId);
    if (!message) return;

    if (message.state === 'DELIVERED' && message.responseCode === 'ok') {
      const bytes = await this.ledger.loadResponseBytes(tenantId, message.id);
      if (bytes) {
        await this.adjudications.recordForClaim(row, message, bytes, false);
      }
    }

    const adjudications = await this.dataSource.query(
      `SELECT processing_outcome, incomplete_response, received_at FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'CLAIM' AND subject_id = $2
        ORDER BY received_at DESC, created_at DESC`,
      [tenantId, row.id],
    );
    const latestReceived: Date | null = adjudications[0]?.received_at ?? null;
    const info = await this.dataSource.query(
      `SELECT 1 FROM nphies_messages
        WHERE "tenantId" = $1 AND direction = 'INBOUND' AND event_code = 'communication-request'
          AND response_to_message_id = $2 AND ($3::timestamptz IS NULL OR created_at > $3::timestamptz) LIMIT 1`,
      [tenantId, row.outboundMessageId, latestReceived],
    );
    const cancelMessage = await this.latestCancelMessage(tenantId, row);
    let cancel: ClaimDeriveFacts['cancel'] = null;
    if (cancelMessage) {
      let outcome: TaskOutcome | null = null;
      if (
        cancelMessage.state === 'DELIVERED' &&
        cancelMessage.responseCode === 'ok'
      ) {
        const body = await this.ledger.loadResponseBytes(
          tenantId,
          cancelMessage.id,
        );
        outcome = body
          ? parseTaskResponse(body, {
              knownErrorCodes:
                row.environment === 'simulated'
                  ? SIMULATED_TASK_ERROR_CODES
                  : new Set<string>(),
            }).outcome
          : 'UNRECOGNISED';
      }
      cancel = { state: cancelMessage.state, outcome };
    }

    const next = deriveClaimStatus({
      message: { state: message.state, responseCode: message.responseCode },
      adjudications: adjudications.map((a: Json) => ({
        processingOutcome: a.processing_outcome,
        incompleteResponse: a.incomplete_response,
      })),
      infoRequestedAfterLatest: info.length > 0,
      cancel,
    });
    if (next === row.status) return;
    const changed = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `UPDATE nphies_claims SET status = $3, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2
            AND status NOT IN ('DRAFT','CANCELLED','NULLIFIED','PAYMENT_ADVISED','PARTIALLY_SETTLED','SETTLED') AND status <> $3
        RETURNING id`,
        [row.id, tenantId, next],
      ),
    );
    if (changed.length > 0) {
      this.logger.log(
        JSON.stringify({ claimId: row.id, status: next, event: 'MIRRORED' }),
      );
    }
  }

  // --- internals -----------------------------------------------------------------------------------------------------

  private async buildRequest(
    tenantId: string,
    row: NphiesClaim,
    environment: 'simulated' | 'oba' | 'production',
    now: Date,
  ) {
    const customer = await this.dataSource
      .getRepository(Customer)
      .findOne({ where: { id: row.customerId, tenant: { id: tenantId } } });
    if (!customer) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CUSTOMER_NOT_FOUND,
        'Customer not found.',
      );
    }
    const coverage = await this.dataSource
      .getRepository(InsuranceCoverage)
      .findOne({
        where: { id: row.coverageId, customerId: row.customerId, tenantId },
      });
    if (!coverage) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.COVERAGE_NOT_FOUND,
        'Coverage not found.',
      );
    }
    if (!customer.national_id) {
      throw invalid('The customer has no identity number; a claim needs one.');
    }
    const { senderLicence, payerLicence } = await this.licences(tenantId, row);
    const items: Json[] = await this.dataSource.query(
      `SELECT i.sequence, i.quantity, i.unit_price, i.factor, i.tax, i.net, i.currency, i.patient_invoice_identifier,
              i.patient_share_collected, to_char(i.service_date, 'YYYY-MM-DD') AS service_date, c.code, cs.uri AS system
         FROM nphies_claim_items i
         JOIN nphies_codes c ON c.id = i.code_id
         JOIN nphies_code_systems cs ON cs.id = c.code_system_id
        WHERE i."tenantId" = $1 AND i.claim_id = $2 ORDER BY i.sequence`,
      [tenantId, row.id],
    );
    const diagnoses: Json[] = await this.dataSource.query(
      `SELECT d.sequence, c.code, cs.uri AS system
         FROM nphies_claim_diagnoses d
         JOIN nphies_codes c ON c.id = d.code_id
         JOIN nphies_code_systems cs ON cs.id = c.code_system_id
        WHERE d.claim_id = $1 AND d."tenantId" = $2 ORDER BY d.sequence`,
      [row.id, tenantId],
    );
    const careTeam = (
      Array.isArray(row.careTeam) ? row.careTeam : []
    ) as Json[];
    const encounter = (row.encounter ?? {}) as Json;

    const gid = (suffix: string) =>
      deterministicGuid(tenantId, `claim:${row.id}:${suffix}`);
    const careSeq = careTeam.map((_, i) => i + 1);
    const diagSeq = diagnoses.map((d) => Number(d.sequence));

    const input: ClaimRequestInput = {
      environment,
      claimType: row.claimType,
      senderLicence,
      payerLicence,
      sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
      destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
      identifier: { system: row.identifierSystem, value: row.identifierValue },
      episodeIdentifier: {
        system: row.identifierSystem,
        value: row.episodeIdentifier,
      },
      patientInvoiceSystem: row.identifierSystem,
      patient: {
        identifierValue: customer.national_id,
        birthDate: dateOnly(customer.date_of_birth),
      },
      coverage: { memberId: coverage.memberIdEnc },
      ...(encounter.kind === 'EMERGENCY'
        ? {
            emergency: {
              encounterStart: encounter.periodStart,
              triageDate: encounter.triageDate,
              emergencyServiceStart: encounter.emergencyServiceStart,
            },
          }
        : {
            encounter: {
              classCode: usable(
                NPHIES_CLAIM_ELEMENTS.ENCOUNTER_CLASS_AMBULATORY,
                environment,
              ),
              classSystem: usable(
                NPHIES_CLAIM_ELEMENTS.ENCOUNTER_CLASS_SYSTEM,
                environment,
              ),
              periodStart: encounter.periodStart,
            },
          }),
      careTeam: careTeam.map((m, i) => ({
        sequence: i + 1,
        practitioner: { system: m.licenceSystem, value: m.licenceValue },
      })),
      diagnoses: diagnoses.map((d) => ({
        sequence: Number(d.sequence),
        system: d.system,
        code: d.code,
      })),
      items: items.map((i) => ({
        sequence: Number(i.sequence),
        productOrService: { system: i.system, code: i.code },
        quantity: Number(i.quantity),
        unitPrice: Number(i.unit_price),
        factor: Number(i.factor),
        tax: Number(i.tax),
        net: Number(i.net),
        currency: i.currency,
        servicedStart: i.service_date,
        careTeamSequence: careSeq,
        diagnosisSequence: diagSeq,
        patientInvoiceIdentifier: i.patient_invoice_identifier,
        patientShare: Number(i.patient_share_collected),
      })),
      preAuthRefs: row.preAuthRefs,
      ...(row.accidentType && row.accidentDate
        ? {
            accident: {
              type: row.accidentType as 'WPA' | 'MVA',
              date: String(row.accidentDate).slice(0, 10),
            },
          }
        : {}),
      ids: {
        bundleId: gid('bundle'),
        messageHeaderId: gid('header'),
        claimId: gid('claim'),
        patientId: gid('patient'),
        providerId: gid('provider'),
        insurerId: gid('insurer'),
        coverageId: gid('coverage'),
        encounterId: gid('encounter'),
        practitionerIds: careTeam.map((_, i) => gid(`practitioner:${i}`)),
      },
      timestamp: now,
    };
    try {
      return buildClaimRequest(input);
    } catch (e) {
      throw this.buildError(e);
    }
  }

  private buildError(e: unknown): unknown {
    if (
      e instanceof SerializationError ||
      e instanceof ContractUnavailableError ||
      e instanceof ClaimTypeRefusedError
    ) {
      return invalid('The claim cannot be built from the stored data.');
    }
    return e;
  }

  private claimTypeOrRefuse(value: string): ClaimType {
    try {
      return assertClaimTypeAllowed(value);
    } catch (e) {
      if (e instanceof ClaimTypeRefusedError) {
        throw invalid(
          'Claims support the Professional, Dental and Vision claim types only.',
        );
      }
      throw e;
    }
  }

  /**
   * The simulator is the only environment a claim is created or sent in (decision D-PS-01, OD-05, T122): outside it an
   * insured-visit claim is refused with a dedicated error before anything is written or any message is created, until the
   * patient-share decision (G-LXXXI) is closed. There is no attestation and no external-copay path.
   */
  private environmentOrRefuse(): 'simulated' | 'oba' | 'production' {
    const gateway = this.gateways.resolve();
    if (!gateway) {
      throw stateConflict('NPHIES is not enabled in this environment.');
    }
    if (gateway.environment !== 'simulated') throw patientShareGate();
    return gateway.environment;
  }

  private identifierFor(
    tenantId: string,
    prefix: string,
    seed: string,
  ): string {
    return `${prefix}-${sha256Hex(Buffer.from(`${tenantId}:${seed}`)).slice(0, 24)}`;
  }

  /** Prior authorizations to cite: the tenant's own, of one patient, ADJUDICATED, the latest version, with a preAuthRef. */
  private async authorizationRefs(
    tenantId: string,
    ids: string[] | undefined,
  ): Promise<{ refs: string[]; customerId: string | null }> {
    const list = ids ?? [];
    if (!Array.isArray(list) || list.some((i) => !isUuid(i))) {
      throw invalid('An authorization reference is invalid.');
    }
    if (list.length === 0) return { refs: [], customerId: null };
    const refs: string[] = [];
    let customerId: string | null = null;
    for (const id of [...new Set(list)]) {
      const [a] = await this.dataSource.query(
        `SELECT a.id, a.customer_id, a.status,
                (SELECT j.pre_auth_ref FROM nphies_adjudications j
                  WHERE j."tenantId" = a."tenantId" AND j.subject_type = 'AUTHORIZATION' AND j.subject_id = a.id
                    AND j.processing_outcome = 'complete' AND j.pre_auth_ref IS NOT NULL
                  ORDER BY j.received_at DESC LIMIT 1) AS pre_auth_ref,
                EXISTS (SELECT 1 FROM nphies_authorizations n WHERE n."tenantId" = a."tenantId" AND n.related_authorization_id = a.id
                         AND n.status NOT IN ('ERROR','CANCELLED')) AS restated
           FROM nphies_authorizations a WHERE a.id = $1 AND a."tenantId" = $2`,
        [id, tenantId],
      );
      if (!a) {
        throw nphiesError(
          ErrorCode.NOT_FOUND,
          NPHIES_REASON.AUTHORIZATION_NOT_FOUND,
          'Authorization not found.',
        );
      }
      if (a.status !== 'ADJUDICATED' || !a.pre_auth_ref) {
        throw stateConflict(
          'A claim can cite only an adjudicated authorization that has a reference.',
        );
      }
      if (a.restated) {
        throw stateConflict(
          'This authorization was restated. Cite the latest version.',
        );
      }
      if (customerId && customerId !== a.customer_id) {
        throw invalid('The authorizations belong to different patients.');
      }
      customerId = a.customer_id;
      refs.push(a.pre_auth_ref);
    }
    return { refs, customerId };
  }

  /**
   * A service sits on at most ONE live claim (T121, T128, T136): another claim with any of these services, in any state but
   * DRAFT, CANCELLED or NULLIFIED, refuses the new one. An ERROR claim still holds its services: a resubmission or a
   * correction waits for NPHIES guidance (T135, T136) and is never done by quietly creating a second claim.
   */
  private async assertServicesFree(
    tenantId: string,
    snapshot: ClaimSnapshot,
    plainNewClaim: boolean,
  ): Promise<void> {
    const serviceIds = snapshot.items.map((i) => i.appointmentServiceId);
    const rows = await this.dataSource.query(
      `SELECT c.status FROM nphies_claim_items i JOIN nphies_claims c ON c.id = i.claim_id AND c."tenantId" = i."tenantId"
        WHERE i."tenantId" = $1 AND i.appointment_service_id = ANY($2) AND c.status <> ALL($3) LIMIT 1`,
      [tenantId, serviceIds, SERVICES_RELEASED_STATES],
    );
    if (rows.length > 0) {
      throw stateConflict(
        plainNewClaim
          ? 'A live claim already holds one of these services. Add later services through a follow-up claim.'
          : 'A live claim already holds one of these services.',
      );
    }
  }

  /** T080 for a plain new claim: no other claim of this appointment and type may be live. */
  private async assertNoOtherLiveClaim(
    tenantId: string,
    row: NphiesClaim,
  ): Promise<void> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM nphies_claims
        WHERE "tenantId" = $1 AND appointment_id = $2 AND claim_type = $3 AND id <> $4 AND related_claim_id IS NULL
          AND status <> ALL($5) LIMIT 1`,
      [
        tenantId,
        row.appointmentId,
        row.claimType,
        row.id,
        SERVICES_RELEASED_STATES,
      ],
    );
    if (rows.length > 0) {
      throw stateConflict(
        'A claim for this appointment and claim type is already live.',
      );
    }
  }

  private async licences(
    tenantId: string,
    row: NphiesClaim,
  ): Promise<{ senderLicence: string; payerLicence: string }> {
    const [profile] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_provider_profiles WHERE id = $1 AND "tenantId" = $2`,
      [row.providerProfileId, tenantId],
    );
    const [payer] = await this.dataSource.query(
      `SELECT licence_value FROM nphies_payers WHERE id = $1`,
      [row.payerId],
    );
    if (!profile || !payer) throw notFound();
    return {
      senderLicence: profile.licence_value,
      payerLicence: payer.licence_value,
    };
  }

  private async latestCancelMessage(
    tenantId: string,
    row: NphiesClaim,
  ): Promise<NphiesMessage | null> {
    return this.dataSource.getRepository(NphiesMessage).findOne({
      where: {
        tenantId,
        environment: row.environment,
        direction: 'OUTBOUND',
        eventCode: 'cancel-request',
        focalIdentifierSystem: row.identifierSystem,
        focalIdentifierValue: row.identifierValue,
      },
      order: { createdAt: 'DESC' },
    });
  }

  private async hasCancelInFlight(
    tenantId: string,
    row: NphiesClaim,
  ): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM nphies_messages
        WHERE "tenantId" = $1 AND environment = $2 AND direction = 'OUTBOUND' AND event_code = 'cancel-request'
          AND focal_identifier_system = $3 AND focal_identifier_value = $4
          AND state IN ('READY','SENDING','OUTCOME_UNKNOWN','STALLED') LIMIT 1`,
      [tenantId, row.environment, row.identifierSystem, row.identifierValue],
    );
    return rows.length > 0;
  }

  private async toView(row: NphiesClaim): Promise<ClaimView> {
    const message = row.outboundMessageId
      ? await this.dataSource.getRepository(NphiesMessage).findOne({
          where: { id: row.outboundMessageId, tenantId: row.tenantId },
        })
      : null;
    const adjRows: Json[] = await this.dataSource.query(
      `SELECT id, received_at, processing_outcome, adjudication_decision, adjudication_decision_code,
              reissue_reason, error_codes, incomplete_response, totals
         FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'CLAIM' AND subject_id = $2
        ORDER BY (processing_outcome = 'complete') DESC, received_at DESC, created_at DESC LIMIT 1`,
      [row.tenantId, row.id],
    );
    const a = adjRows[0];
    const reasonRows: Json[] = a
      ? await this.dataSource.query(
          `SELECT DISTINCT upper(split_part(rc, '-', 1)) AS category
             FROM nphies_adjudication_items i, unnest(i.reason_codes) rc
            WHERE i."tenantId" = $1 AND i.adjudication_id = $2`,
          [row.tenantId, a.id],
        )
      : [];
    const adjudication: ClaimAdjudicationView | null = a
      ? {
          id: a.id,
          receivedAt: a.received_at,
          processingOutcome: a.processing_outcome,
          decision: a.adjudication_decision,
          decisionCode: a.adjudication_decision_code,
          reissueReason: a.reissue_reason,
          rejectionCategories: reasonRows
            .map((r) => r.category as string)
            .filter((c) => ['AD', 'CV', 'MN', 'SE', 'BE'].includes(c))
            .sort(),
          errorCodes: a.error_codes ?? [],
          incompleteResponse: a.incomplete_response,
          totals: a.totals,
        }
      : null;

    const approvedRows: Json[] = a
      ? await this.dataSource.query(
          `SELECT item_sequence, category, amount, value FROM nphies_adjudication_items
            WHERE "tenantId" = $1 AND adjudication_id = $2`,
          [row.tenantId, a.id],
        )
      : [];
    const approvedBySeq = new Map<number, ClaimItemView['approved']>();
    for (const r of approvedRows) {
      const seq = Number(r.item_sequence);
      const bucket = approvedBySeq.get(seq) ?? {};
      bucket[r.category] = {
        amount: r.amount === null ? null : Number(r.amount),
        value: r.value === null ? null : Number(r.value),
      };
      approvedBySeq.set(seq, bucket);
    }
    const itemRows: Json[] = await this.dataSource.query(
      `SELECT i.sequence, i.quantity, i.unit_price, i.factor, i.tax, i.net, i.currency, i.patient_share_collected, c.code
         FROM nphies_claim_items i JOIN nphies_codes c ON c.id = i.code_id
        WHERE i."tenantId" = $1 AND i.claim_id = $2 ORDER BY i.sequence`,
      [row.tenantId, row.id],
    );
    const items: ClaimItemView[] = itemRows.map((i) => ({
      sequence: Number(i.sequence),
      code: i.code,
      quantity: Number(i.quantity),
      unitPrice: Number(i.unit_price),
      factor: Number(i.factor),
      tax: Number(i.tax),
      net: Number(i.net),
      currency: i.currency,
      patientShareCollected: Number(i.patient_share_collected),
      approved: approvedBySeq.get(Number(i.sequence)) ?? {},
    }));

    const status = row.status as ClaimStatus;
    // Only an ADJUDICATED, complete-by-the-rules response shows a decision.
    const decision =
      status === 'ADJUDICATED' &&
      adjudication &&
      !adjudication.incompleteResponse
        ? adjudication.decision
        : null;

    let largeClaim = false;
    if (status === 'PENDING_AT_PAYER' && message) {
      const body = await this.ledger.loadResponseBytes(
        row.tenantId,
        message.id,
      );
      try {
        const doc = body ? JSON.parse(body.toString('utf8')) : null;
        largeClaim = (Array.isArray(doc?.meta?.tag) ? doc.meta.tag : []).some(
          (t: Json) => t?.code === 'large-claim',
        );
      } catch {
        largeClaim = false;
      }
    }
    let errorCodes: string[] = adjudication?.errorCodes ?? [];
    if (status === 'ERROR' && errorCodes.length === 0 && message) {
      const body = await this.ledger.loadResponseBytes(
        row.tenantId,
        message.id,
      );
      if (body) errorCodes = parseClaimResponse(body).errorCodes.slice(0, 20);
    }
    const cancelMessage = await this.latestCancelMessage(row.tenantId, row);
    return {
      id: row.id,
      appointmentId: row.appointmentId,
      customerId: row.customerId,
      coverageId: row.coverageId,
      payerId: row.payerId,
      environment: row.environment,
      claimType: row.claimType,
      identifierValue: row.identifierValue,
      episodeIdentifier: row.episodeIdentifier,
      relatedClaimId: row.relatedClaimId,
      preAuthRefs: row.preAuthRefs,
      totalNet: row.totalNet,
      currency: row.currency,
      status,
      displayState: claimDisplayState(status, decision, largeClaim),
      decision,
      processingOutcome: adjudication?.processingOutcome ?? null,
      largeClaim,
      items,
      adjudication,
      taxReconciliation: a
        ? await this.adjudications.taxReconciliation(row.tenantId, row.id, a.id)
        : [],
      messageState: message?.state ?? null,
      cancelState: cancelMessage?.state ?? null,
      errorCodes,
      createdAt: row.createdAt,
    };
  }

  private async load(tenantId: string, id: string): Promise<NphiesClaim> {
    const row = isUuid(id)
      ? await this.dataSource
          .getRepository(NphiesClaim)
          .findOne({ where: { id, tenantId } })
      : null;
    if (!row) throw notFound();
    return row;
  }

  private findByIdentifier(
    tenantId: string,
    environment: string,
    system: string,
    value: string,
  ): Promise<NphiesClaim | null> {
    return this.dataSource.getRepository(NphiesClaim).findOne({
      where: {
        tenantId,
        environment,
        identifierSystem: system,
        identifierValue: value,
      },
    });
  }

  /** The payer must be in the registry of this environment AND linked to this clinic profile. */
  private async assertPayerLinked(
    tenantId: string,
    profileId: string,
    payerId: string,
    environment: string,
  ): Promise<void> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM nphies_payers p
         JOIN nphies_tenant_payers tp ON tp.payer_id = p.id AND tp."tenantId" = $1 AND tp.provider_profile_id = $2 AND tp.is_active = true
        WHERE p.id = $3 AND p.environment = $4 AND p.is_active = true`,
      [tenantId, profileId, payerId, environment],
    );
    if (rows.length === 0) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PAYER_LINK_UNKNOWN,
        'The payer is not linked to this clinic.',
      );
    }
  }
}

const dateOnly = (v: unknown): string | undefined => {
  if (!v) return undefined;
  if (typeof v === 'string') return v.slice(0, 10);
  return (v as Date).toISOString().slice(0, 10);
};
