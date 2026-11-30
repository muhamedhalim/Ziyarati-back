import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { Customer } from '../../../entities/CRM/Customer';
import { InsuranceCoverage } from '../../../entities/Nphies/InsuranceCoverage';
import { NphiesAuthorization } from '../../../entities/Nphies/NphiesAuthorization';
import { NphiesMessage } from '../../../entities/Nphies/NphiesMessage';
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
  PriorAuthorizationInput,
  buildPriorAuthorizationRequest,
} from '../fhir/builders/prior-authorization.builder';
import { buildTaskRequest } from '../fhir/builders/task.builder';
import {
  ContractUnavailableError,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_EVENTS,
  NPHIES_EXTENSIONS,
  usable,
} from '../fhir/nphies-contract.v2_7';
import {
  ClaimResponseParseOptions,
  parseClaimResponse,
} from '../fhir/parsers/claim-response.parser';
import {
  TaskOutcome,
  parseTaskResponse,
} from '../fhir/parsers/task-response.parser';
import { SerializationError } from '../fhir/serialization';
import {
  SIMULATED_DECISION_CODES,
  SIMULATED_TASK_ERROR_CODES,
} from '../fhir/simulated-response-codes';
import { SIMULATED_DECISION_EXTENSION_URL } from '../transport/simulated-nphies.gateway';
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
  AuthorizationStatus,
  DeriveFacts,
  DisplayState,
  deriveAuthorizationStatus,
  displayStateOf,
} from './authorization-status';

/** Audit actions (additive, Principle XX). Identifiers and statuses only: no member id, identity number or payload. */
export const NPHIES_AUTHORIZATION_AUDIT = {
  CREATED: 'nphies.authorization.create',
  SUBMITTED: 'nphies.authorization.submit',
  RESTATED: 'nphies.authorization.restate',
  CANCEL_REQUESTED: 'nphies.authorization.cancel',
} as const;

export interface AuthorizationItemInput {
  /** A row of the imported NPHIES service code list. */
  codeId: string;
  quantity: number;
  unitPrice: number;
  /** Defaults to 1. */
  factor?: number;
  /** Defaults to 0. The net already includes it. */
  tax?: number;
  /** YYYY-MM-DD: set for a service ALREADY provided (V2.7 §7.3.1). */
  servicedStart?: string;
}

export interface CreateAuthorizationInput {
  customerId: string;
  coverageId: string;
  claimType: string;
  branchId?: string;
  /** YYYY-MM-DD, the day of the encounter. Today (UTC) when omitted. */
  serviceDate?: string;
  /** ISO 4217. Defaults to SAR. */
  currency?: string;
  items: AuthorizationItemInput[];
  diagnosisCodeIds?: string[];
  practitionerIdentityIds?: string[];
}

export interface RestateAuthorizationInput {
  /** ALL the services of the restated authorization, not only the new ones (V2.7 §7.3.1). */
  items: AuthorizationItemInput[];
  diagnosisCodeIds?: string[];
  practitionerIdentityIds?: string[];
}

export interface AuthorizationItemView {
  sequence: number;
  codeId: string;
  code: string;
  quantity: number;
  unitPrice: number;
  factor: number;
  tax: number;
  net: number;
  currency: string;
  servicedStart: string | null;
}

export interface AdjudicationView {
  id: string;
  receivedAt: Date;
  processingOutcome: string;
  decision: string | null;
  decisionCode: string | null;
  preAuthRef: string | null;
  reissueReason: string | null;
  rejectionCategories: string[];
  errorCodes: string[];
  incompleteResponse: boolean;
  totals: unknown;
}

export interface AuthorizationView {
  id: string;
  versionNo: number;
  rootAuthorizationId: string | null;
  relatedAuthorizationId: string | null;
  customerId: string;
  coverageId: string;
  payerId: string;
  environment: string;
  claimType: string;
  identifierValue: string;
  status: AuthorizationStatus;
  /** What the screen says; Approved / Partially approved / Rejected come only from the adjudication decision. */
  displayState: DisplayState;
  /** From `adjudication_decision` of the speaking adjudication; null while partial, queued or incomplete. */
  decision: string | null;
  processingOutcome: string | null;
  preAuthRef: string | null;
  items: AuthorizationItemView[];
  adjudication: AdjudicationView | null;
  /** State of the request message, so the UI can say "sending" rather than "failed". */
  messageState: string | null;
  /** State of the latest cancel message, when a cancellation was asked for. */
  cancelState: string | null;
  errorCodes: string[];
  createdAt: Date;
}

export type InboundApplyResult =
  | { result: 'APPLIED'; authorizationId: string }
  | { result: 'UNMATCHED' | 'INVALID' | 'IGNORED' };

const invalid = (message: string) =>
  nphiesError(
    ErrorCode.BAD_REQUEST,
    NPHIES_REASON.AUTHORIZATION_INVALID,
    message,
  );
const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.AUTHORIZATION_NOT_FOUND,
    'Authorization not found.',
  );
const stateConflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.AUTHORIZATION_STATE,
    message,
    {},
    HttpStatus.CONFLICT,
  );

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ITEMS = 100;
const money2 = (n: number): number => Math.round(n * 100) / 100;

type Json = Record<string, any>;

/**
 * Prior authorization (spec 020, tasks T109, T110, T111; data-model D2, S2/S3 revision 2; V2.7 §7.2, §7.3.1, §7.3.2).
 *
 *   create    -> DRAFT row and its lines (tenant scoped, every code and practitioner checked, an excluded claim type refused
 *                BEFORE anything is written). The same Idempotency-Key always returns the same authorization.
 *   submit    -> the frozen message is persisted by the ledger (bytes, ids, outbox: one transaction), the row leaves DRAFT and
 *                its snapshot freezes. A second submit returns the same authorization and never a second message.
 *   worker    -> `NphiesTransmitService` sends the exact bytes; this service only READS the outcome
 *                (`applyOutcomeForMessage`) and mirrors it. The status is DERIVED from the ledger (`deriveAuthorizationStatus`).
 *   restate   -> a NEW version (`related.claim`, relationship `prior`) with ALL the services; the original is never edited.
 *   cancel    -> a cancel Task whose focus is the ORIGINAL business identifier; the outcome comes only from the parsed Task.
 *
 * A decision is never inferred from the processing outcome. Every query names the tenant, and a foreign id is a 404.
 * The member id and the identity number never leave this service except inside the frozen, encrypted message. Nothing is
 * logged but identifiers and states.
 */
@Injectable()
export class AuthorizationService {
  private readonly logger = new Logger('NphiesAuthorization');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly profiles: NphiesProviderProfileService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly preconditions: NphiesTransactionPreconditions,
    private readonly matcher: NphiesInboundMatcherService,
    private readonly audit: ActivityAuditService,
  ) {}

  // --- create --------------------------------------------------------------------------------------------------------

  async create(
    tenantId: string,
    actorUserId: string | null,
    input: CreateAuthorizationInput,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ authorization: AuthorizationView; created: boolean }> {
    const claimType = this.claimTypeOrRefuse(input.claimType);
    const environment = this.environmentOrRefuse();
    const customer = await this.loadCustomer(tenantId, input.customerId);
    const coverage = await this.loadCoverage(
      tenantId,
      customer.id,
      input.coverageId,
    );
    if (input.branchId) await this.assertBranch(tenantId, input.branchId);
    const serviceDate = input.serviceDate ?? now.toISOString().slice(0, 10);
    if (!DATE_RE.test(serviceDate) || Number.isNaN(Date.parse(serviceDate))) {
      throw invalid('The service date must be a real YYYY-MM-DD date.');
    }
    const currency = (input.currency ?? 'SAR').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw invalid('The currency is invalid.');

    const profile = await this.profiles.resolveForBranch(
      tenantId,
      environment,
      input.branchId ?? null,
    );
    await this.assertPayerLinked(
      tenantId,
      profile.id,
      coverage.payerId,
      environment,
    );

    const lines = await this.validateLines(input.items);
    await this.assertCodesExist(lines.map((l) => l.codeId));
    const diagnosisCodeIds = await this.validateCodeIds(
      input.diagnosisCodeIds,
      'diagnosis',
    );
    const practitionerIdentityIds = await this.validatePractitioners(
      tenantId,
      input.practitionerIdentityIds,
    );

    const identifierSystem = usable(
      NPHIES_CLAIM_ELEMENTS.CLAIM_IDENTIFIER_SYSTEM,
      environment,
    );
    const identifierValue = this.identifierFor(
      tenantId,
      `authorization:${idempotencyKey}`,
    );
    const existing = await this.findByIdentifier(
      tenantId,
      environment,
      identifierSystem,
      identifierValue,
    );
    if (existing) {
      const same =
        existing.customerId === customer.id &&
        existing.coverageId === coverage.id &&
        existing.claimType === claimType;
      if (!same) {
        throw stateConflict(
          'The Idempotency-Key was already used for a different authorization.',
        );
      }
      return { authorization: await this.toView(existing), created: false };
    }

    const clinical = { serviceDate, diagnosisCodeIds, practitionerIdentityIds };
    let rowId: string;
    try {
      rowId = await this.dataSource.transaction(async (m) => {
        const [row] = returnedRows<{ id: string }>(
          await m.query(
            `INSERT INTO nphies_authorizations ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id,
                environment, claim_type, identifier_system, identifier_value, clinical, status, version_no, origin)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'DRAFT', 1, 'PROVIDER_REQUEST') RETURNING id`,
            [
              tenantId,
              input.branchId ?? null,
              profile.id,
              customer.id,
              coverage.id,
              coverage.payerId,
              environment,
              claimType,
              identifierSystem,
              identifierValue,
              JSON.stringify(clinical),
            ],
          ),
        );
        await this.insertItems(m, tenantId, row.id, lines, currency);
        return row.id;
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        // Lost a race on the same key: the winner's authorization is the answer.
        const winner = await this.findByIdentifier(
          tenantId,
          environment,
          identifierSystem,
          identifierValue,
        );
        if (winner) {
          return { authorization: await this.toView(winner), created: false };
        }
      }
      throw e;
    }
    await this.audit.record({
      tenantId,
      action: NPHIES_AUTHORIZATION_AUDIT.CREATED,
      entityType: 'NphiesAuthorization',
      entityId: rowId,
      actorUserId,
      branchId: input.branchId ?? null,
      after: { claimType, environment, versionNo: 1, items: lines.length },
    });
    return {
      authorization: await this.toView(await this.load(tenantId, rowId)),
      created: true,
    };
  }

  // --- submit --------------------------------------------------------------------------------------------------------

  /** Idempotent: a row that already left DRAFT is returned as it is, and no second message is created. */
  async submit(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    now: Date = new Date(),
  ): Promise<{ authorization: AuthorizationView; submitted: boolean }> {
    let row = await this.load(tenantId, id);
    if (row.status !== 'DRAFT') {
      return { authorization: await this.get(tenantId, id), submitted: false };
    }
    const environment = this.environmentOrRefuse();
    if (row.environment !== environment) {
      throw stateConflict(
        'The authorization belongs to another NPHIES environment than this process.',
      );
    }
    assertClaimTypeAllowedSafe(row.claimType);

    const built = await this.buildRequest(tenantId, row, environment, now);
    let message: NphiesMessage;
    try {
      const outcome = await this.ledger.createOutbound({
        tenantId,
        providerProfileId: row.providerProfileId,
        environment,
        eventCode: usable(NPHIES_EVENTS.PRIORAUTH_REQUEST, environment),
        bundle: built.bundle,
        bytes: built.bytes,
        bundleId: built.bundleId,
        messageHeaderId: built.messageHeaderId,
        focalIdentifierSystem: row.identifierSystem,
        focalIdentifierValue: row.identifierValue,
        correlationId: row.id,
        createdByUserId: actorUserId,
      });
      message = outcome.message;
    } catch (e) {
      throw this.buildError(e);
    }
    // The snapshot columns and the status change in ONE statement while the row is still DRAFT (the snapshot guard
    // freezes everything but `status`, `outbound_message_id` and `updated_at` the moment it leaves DRAFT).
    const changed = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `UPDATE nphies_authorizations
            SET status = 'SUBMITTED', outbound_message_id = $3, snapshot_built_at = now(), snapshot_sha256 = $4, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status = 'DRAFT'
        RETURNING id`,
        [row.id, tenantId, message.id, message.requestSha256],
      ),
    );
    if (changed.length > 0) {
      await this.audit.record({
        tenantId,
        action: NPHIES_AUTHORIZATION_AUDIT.SUBMITTED,
        entityType: 'NphiesAuthorization',
        entityId: row.id,
        actorUserId,
        branchId: row.branchId,
        after: { versionNo: row.versionNo, environment },
      });
    }
    // The worker may already have the outcome (a fast simulator): read it now so the answer is not one poll behind.
    await this.refresh(tenantId, row.id);
    row = await this.load(tenantId, row.id);
    return {
      authorization: await this.toView(row),
      submitted: changed.length > 0,
    };
  }

  // --- restate -------------------------------------------------------------------------------------------------------

  /**
   * A restatement is a NEW version that carries ALL the services (V2.7 §7.3.1 Table 37): `related.claim` names the
   * version it restates with relationship `prior`, `servicePeriod.start` marks the services already provided, and the
   * `preAuthRef` is the stable reference the payer gave the original. The original row is never touched. It is
   * refused with 409 while the original (or any version of the chain) has not settled, and it is submitted at once.
   */
  async restate(
    tenantId: string,
    actorUserId: string | null,
    originalId: string,
    input: RestateAuthorizationInput,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ authorization: AuthorizationView; created: boolean }> {
    const environment = this.environmentOrRefuse();
    await this.refresh(tenantId, originalId);
    const original = await this.load(tenantId, originalId);
    const identifierValue = this.identifierFor(
      tenantId,
      `authorization-restate:${original.id}:${idempotencyKey}`,
    );
    const already = await this.findByIdentifier(
      tenantId,
      original.environment,
      original.identifierSystem,
      identifierValue,
    );
    if (already) {
      if (already.relatedAuthorizationId !== original.id) {
        throw stateConflict(
          'The Idempotency-Key was already used for a different authorization.',
        );
      }
      const view = await this.submit(tenantId, actorUserId, already.id, now);
      return { authorization: view.authorization, created: false };
    }

    await this.preconditions.assertAllowed(tenantId, 'RESTATEMENT', {
      environment: original.environment as 'simulated' | 'oba' | 'production',
      authorizationId: original.id,
    });
    if (await this.hasCancelInFlight(tenantId, original)) {
      throw stateConflict(
        'A cancellation of this authorization is still in flight.',
      );
    }
    const successor = await this.dataSource.query(
      `SELECT 1 FROM nphies_authorizations
        WHERE "tenantId" = $1 AND related_authorization_id = $2 AND status NOT IN ('ERROR','CANCELLED') LIMIT 1`,
      [tenantId, original.id],
    );
    if (successor.length > 0) {
      throw stateConflict(
        'This version was already restated. Restate the latest version.',
      );
    }
    const preAuthRef = await this.preAuthRefOf(tenantId, original);
    if (!preAuthRef) {
      throw stateConflict(
        'The payer gave this authorization no reference, so it cannot be restated.',
      );
    }

    const currency = await this.currencyOf(tenantId, original.id);
    const lines = await this.validateLines(input.items);
    await this.assertCodesExist(lines.map((l) => l.codeId));
    const previous = (original.clinical ?? {}) as Json;
    const diagnosisCodeIds = input.diagnosisCodeIds
      ? await this.validateCodeIds(input.diagnosisCodeIds, 'diagnosis')
      : ((previous.diagnosisCodeIds as string[] | undefined) ?? []);
    const practitionerIdentityIds = input.practitionerIdentityIds
      ? await this.validatePractitioners(
          tenantId,
          input.practitionerIdentityIds,
        )
      : ((previous.practitionerIdentityIds as string[] | undefined) ?? []);
    const clinical = {
      serviceDate:
        (previous.serviceDate as string | undefined) ??
        now.toISOString().slice(0, 10),
      diagnosisCodeIds,
      practitionerIdentityIds,
    };

    const rootId = original.rootAuthorizationId ?? original.id;
    const rowId = await this.dataSource.transaction(async (m) => {
      // Serialise concurrent restatements of the same original.
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `nphies-pa-restate:${original.id}`,
      ]);
      const open = await m.query(
        `SELECT 1 FROM nphies_authorizations WHERE "tenantId" = $1 AND related_authorization_id = $2 AND status NOT IN ('ERROR','CANCELLED') LIMIT 1`,
        [tenantId, original.id],
      );
      if (open.length > 0) {
        throw stateConflict(
          'A restatement of this version is already in progress.',
        );
      }
      const [row] = returnedRows<{ id: string }>(
        await m.query(
          `INSERT INTO nphies_authorizations ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id,
              environment, claim_type, identifier_system, identifier_value, clinical, pre_auth_ref, status,
              version_no, root_authorization_id, related_authorization_id, related_relationship, origin)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, 'DRAFT', $13, $14, $15, 'prior', 'PROVIDER_REQUEST')
           RETURNING id`,
          [
            tenantId,
            original.branchId,
            original.providerProfileId,
            original.customerId,
            original.coverageId,
            original.payerId,
            original.environment,
            original.claimType,
            original.identifierSystem,
            identifierValue,
            JSON.stringify(clinical),
            preAuthRef,
            original.versionNo + 1,
            rootId,
            original.id,
          ],
        ),
      );
      await this.insertItems(m, tenantId, row.id, lines, currency);
      return row.id;
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_AUTHORIZATION_AUDIT.RESTATED,
      entityType: 'NphiesAuthorization',
      entityId: rowId,
      actorUserId,
      branchId: original.branchId,
      after: {
        versionNo: original.versionNo + 1,
        restatesId: original.id,
        environment,
      },
    });
    const submitted = await this.submit(tenantId, actorUserId, rowId, now);
    return { authorization: submitted.authorization, created: true };
  }

  // --- cancel --------------------------------------------------------------------------------------------------------

  /**
   * Cancels an UNUSED authorization through a cancel Task whose focus is the ORIGINAL business identifier (V2.7 §7.3.1–
   * 7.3.2). The row is not edited here: the outcome comes only from the parsed Task response, applied by the worker.
   * A `nullify` input is never passed (T127).
   */
  async cancel(
    tenantId: string,
    actorUserId: string | null,
    id: string,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ authorization: AuthorizationView; created: boolean }> {
    const environment = this.environmentOrRefuse();
    await this.refresh(tenantId, id);
    const row = await this.load(tenantId, id);
    const ids = (suffix: string) =>
      deterministicGuid(
        tenantId,
        `authorization-cancel:${row.id}:${idempotencyKey}:${suffix}`,
      );
    const existing = await this.cancelMessageByBundle(
      tenantId,
      row.environment,
      ids('bundle'),
    );
    if (existing) {
      return { authorization: await this.toView(row), created: false };
    }

    await this.preconditions.assertAllowed(tenantId, 'CANCEL', {
      environment: row.environment as 'simulated' | 'oba' | 'production',
      authorizationId: row.id,
    });
    const superseded = await this.dataSource.query(
      `SELECT 1 FROM nphies_authorizations
        WHERE "tenantId" = $1 AND related_authorization_id = $2 AND status NOT IN ('ERROR','CANCELLED') LIMIT 1`,
      [tenantId, row.id],
    );
    if (superseded.length > 0) {
      throw stateConflict(
        'This version was restated. Cancel the latest version.',
      );
    }
    if (await this.hasCancelInFlight(tenantId, row)) {
      throw stateConflict(
        'A cancellation of this authorization is already in flight.',
      );
    }
    const preAuthRef = await this.preAuthRefOf(tenantId, row);
    if (preAuthRef) {
      const used = await this.dataSource.query(
        `SELECT 1 FROM nphies_claims WHERE "tenantId" = $1 AND $2 = ANY(pre_auth_refs) LIMIT 1`,
        [tenantId, preAuthRef],
      );
      if (used.length > 0) {
        throw stateConflict(
          'A claim already refers to this authorization, so it is not unused and cannot be cancelled.',
        );
      }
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
        action: NPHIES_AUTHORIZATION_AUDIT.CANCEL_REQUESTED,
        entityType: 'NphiesAuthorization',
        entityId: row.id,
        actorUserId,
        branchId: row.branchId,
        after: { versionNo: row.versionNo, environment },
      });
    }
    return {
      authorization: await this.get(tenantId, row.id),
      created: outcome.created,
    };
  }

  // --- read ----------------------------------------------------------------------------------------------------------

  /** One authorization of this tenant, with its outcome mirrored from the ledger first. */
  async get(tenantId: string, id: string): Promise<AuthorizationView> {
    await this.refresh(tenantId, id);
    return this.toView(await this.load(tenantId, id));
  }

  async list(
    tenantId: string,
    filter: {
      customerId?: string;
      status?: string;
      limit?: number;
      offset?: number;
      /** Branch narrowing (MT-CHK007): null or absent is tenant-wide, an array restricts to those branches. */
      branchIds?: string[] | null;
    } = {},
  ): Promise<AuthorizationView[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    const params: unknown[] = [tenantId];
    let where = `"tenantId" = $1`;
    if (filter.customerId) {
      if (!isUuid(filter.customerId)) return [];
      params.push(filter.customerId);
      where += ` AND customer_id = $${params.length}`;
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
      `SELECT id FROM nphies_authorizations WHERE ${where} ORDER BY created_at DESC, id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const out: AuthorizationView[] = [];
    // The list reads the persisted status: the worker mirrors every outcome (applyOutcomeForMessage) and an inbound
    // answer applies at once. `get` stays the self-healing read that re-derives the status from the ledger.
    for (const r of rows) {
      out.push(await this.toView(await this.load(tenantId, r.id)));
    }
    return out;
  }

  // --- worker and inbound --------------------------------------------------------------------------------------------

  /**
   * Called by the worker after a transmit: mirrors the message outcome on the authorization that owns the message (the
   * request, or a cancel Task about it). A message that belongs to no authorization is ignored. Never throws into the
   * job: the ledger is already correct.
   */
  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    try {
      const own = await this.dataSource
        .getRepository(NphiesAuthorization)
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
   * Applies an inbound message that was DELIVERED to this clinic (a poll result): a ClaimResponse that answers a request
   * of ours (matched by `MessageHeader.response.identifier`, never by a payload identifier alone), or a
   * CommunicationRequest about one of our authorizations (information requested). An invalid or unmatched message
   * changes NO state; recording it in quarantine is the inbound pipeline's job (T145). The poll itself is task T143.
   */
  async applyInbound(
    tenantId: string,
    providerProfileId: string,
    environment: 'simulated' | 'oba' | 'production',
    bytes: Buffer,
  ): Promise<InboundApplyResult> {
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
        .getRepository(NphiesAuthorization)
        .findOne({ where: { tenantId, outboundMessageId: match.messageId } });
      if (!row) return { result: 'IGNORED' };
      const outbound = await this.ledger.get(tenantId, match.messageId);
      if (!outbound) return { result: 'IGNORED' };
      await this.recordAdjudication(row, outbound, bytes, true);
      await this.refresh(tenantId, row.id);
      return { result: 'APPLIED', authorizationId: row.id };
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
      return { result: 'APPLIED', authorizationId: row.id };
    }
    return { result: 'IGNORED' };
  }

  // --- status derivation ---------------------------------------------------------------------------------------------

  /** Recomputes the business status from the ledger facts and records it (compare-and-set; CANCELLED is final). */
  async refresh(tenantId: string, id: string): Promise<void> {
    const row = await this.load(tenantId, id);
    if (row.status === 'DRAFT' || !row.outboundMessageId) return;
    if (row.status === 'CANCELLED' || row.status === 'NULLIFIED') return;
    const message = await this.ledger.get(tenantId, row.outboundMessageId);
    if (!message) return;

    // The synchronous answer: record it as an inbound message and an adjudication once (idempotent).
    if (message.state === 'DELIVERED' && message.responseCode === 'ok') {
      const bytes = await this.ledger.loadResponseBytes(tenantId, message.id);
      if (bytes) await this.recordAdjudication(row, message, bytes, false);
    }

    const adjudications = await this.dataSource.query(
      `SELECT processing_outcome, incomplete_response, received_at FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'AUTHORIZATION' AND subject_id = $2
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
    let cancel: DeriveFacts['cancel'] = null;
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

    const next = deriveAuthorizationStatus({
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
        `UPDATE nphies_authorizations SET status = $3, updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND status NOT IN ('DRAFT','CANCELLED','NULLIFIED') AND status <> $3
        RETURNING id`,
        [row.id, tenantId, next],
      ),
    );
    if (changed.length > 0) {
      this.logger.log(
        JSON.stringify({
          authorizationId: row.id,
          status: next,
          event: 'MIRRORED',
        }),
      );
    }
  }

  // --- internals -----------------------------------------------------------------------------------------------------

  /**
   * Stores ONE inbound ClaimResponse as an inbound ledger row and an adjudication with its lines. Idempotent: the same
   * inbound message is recorded once, even when two refreshes race (an advisory lock per authorization). A complete
   * response that misses a mandatory item category, or that does not answer every requested service, is stored flagged
   * `incomplete_response` with no decision, and the authorization shows ERROR: it never silently drives a state.
   */
  private async recordAdjudication(
    row: NphiesAuthorization,
    outbound: NphiesMessage,
    bytes: Buffer,
    storeEvidence: boolean,
  ): Promise<void> {
    let doc: Json;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      return;
    }
    const header: Json = doc?.entry?.[0]?.resource ?? {};
    if (
      !GUID_RE.test(String(doc?.id ?? '')) ||
      !GUID_RE.test(String(header.id ?? ''))
    ) {
      return;
    }
    const parsed = parseClaimResponse(
      bytes,
      this.parseOptions(row.environment),
    );
    if (!parsed.found) return;

    const inbound = await this.ledger.recordInbound({
      tenantId: row.tenantId,
      providerProfileId: row.providerProfileId,
      environment: row.environment as 'simulated' | 'oba' | 'production',
      eventCode: String(header.eventCoding?.code ?? 'claim-response'),
      bundleId: doc.id,
      messageHeaderId: header.id,
      responseToMessageId: outbound.id,
      bytes,
      correlationId: row.id,
      storeEvidence,
    });

    const requested: number[] = (
      await this.dataSource.query(
        `SELECT sequence FROM nphies_authorization_items WHERE "tenantId" = $1 AND authorization_id = $2 ORDER BY sequence`,
        [row.tenantId, row.id],
      )
    ).map((r: Json) => Number(r.sequence));

    await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `nphies-pa-adjudication:${row.id}`,
      ]);
      const seen = await m.query(
        `SELECT 1 FROM nphies_adjudications WHERE "tenantId" = $1 AND subject_type = 'AUTHORIZATION' AND subject_id = $2 AND inbound_message_id = $3 LIMIT 1`,
        [row.tenantId, row.id, inbound.message.id],
      );
      if (seen.length > 0) return;

      const answered = new Set(
        parsed.items
          .map((i) => i.sequence)
          .filter((s): s is number => s !== null),
      );
      const unanswered =
        parsed.processingOutcome === 'complete'
          ? requested.filter((s) => !answered.has(s))
          : [];
      const incomplete = parsed.incompleteResponse || unanswered.length > 0;
      const errorCodes = [
        ...parsed.errorCodes,
        ...(incomplete ? ['INCOMPLETE_RESPONSE'] : []),
      ].slice(0, 20);

      const [adj] = returnedRows<{ id: string }>(
        await m.query(
          `INSERT INTO nphies_adjudications ("tenantId", subject_type, subject_id, inbound_message_id, response_identifier,
              processing_outcome, adjudication_decision, adjudication_decision_code, pre_auth_ref, pre_auth_period,
              reissue_reason, error_codes, incomplete_response)
           VALUES ($1, 'AUTHORIZATION', $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12) RETURNING id`,
          [
            row.tenantId,
            row.id,
            inbound.message.id,
            parsed.responseIdentifier,
            parsed.processingOutcome ?? 'error',
            incomplete ? null : parsed.decision,
            incomplete ? null : parsed.decisionCode,
            parsed.preAuthRef,
            parsed.preAuthPeriod ? JSON.stringify(parsed.preAuthPeriod) : null,
            parsed.reissueReason,
            errorCodes,
            incomplete,
          ],
        ),
      );
      for (const item of parsed.items) {
        if (item.sequence === null) continue;
        for (const line of item.lines) {
          if (line.amount === null && line.value === null) continue;
          await m.query(
            `INSERT INTO nphies_adjudication_items ("tenantId", adjudication_id, item_sequence, category, amount, value, currency, reason_codes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (adjudication_id, item_sequence, category) DO NOTHING`,
            [
              row.tenantId,
              adj.id,
              item.sequence,
              line.category.slice(0, 64),
              line.amount,
              line.value,
              line.currency && /^[A-Z]{3}$/.test(line.currency)
                ? line.currency
                : null,
              line.reasonCodes,
            ],
          );
        }
      }
      // Display-only totals per category, derived from the lines just stored.
      await m.query(
        `UPDATE nphies_adjudications SET totals = (
            SELECT jsonb_object_agg(category, total) FROM (
              SELECT category, sum(amount)::text AS total FROM nphies_adjudication_items
               WHERE "tenantId" = $1 AND adjudication_id = $2 AND amount IS NOT NULL GROUP BY category) t)
          WHERE id = $2 AND "tenantId" = $1`,
        [row.tenantId, adj.id],
      );
    });
  }

  private parseOptions(environment: string): ClaimResponseParseOptions {
    if (environment === 'simulated') {
      return {
        decisionExtensionUrl: SIMULATED_DECISION_EXTENSION_URL,
        decisionCodes: SIMULATED_DECISION_CODES,
      };
    }
    return {
      decisionExtensionUrl: NPHIES_EXTENSIONS.ADJUDICATION_OUTCOME.value,
      decisionCodes: new Map(),
    };
  }

  private async buildRequest(
    tenantId: string,
    row: NphiesAuthorization,
    environment: 'simulated' | 'oba' | 'production',
    now: Date,
  ) {
    const customer = await this.loadCustomer(tenantId, row.customerId);
    const coverage = await this.loadCoverage(
      tenantId,
      customer.id,
      row.coverageId,
    );
    const identity = customer.national_id;
    if (!identity) {
      throw invalid(
        'The customer has no identity number; a prior authorization needs one.',
      );
    }
    const { senderLicence, payerLicence } = await this.licences(tenantId, row);
    const items = await this.itemRows(tenantId, row.id);
    const clinical = (row.clinical ?? {}) as Json;
    const serviceDate: string =
      (clinical.serviceDate as string | undefined) ??
      now.toISOString().slice(0, 10);

    const diagnosisIds =
      (clinical.diagnosisCodeIds as string[] | undefined) ?? [];
    const diagnoses = diagnosisIds.length
      ? await this.codeRows(diagnosisIds)
      : [];
    const practitionerIds =
      (clinical.practitionerIdentityIds as string[] | undefined) ?? [];
    const practitioners = practitionerIds.length
      ? await this.practitionerRows(tenantId, practitionerIds)
      : [];

    let restates: { system: string; value: string } | undefined;
    if (row.relatedAuthorizationId) {
      const prior = await this.load(tenantId, row.relatedAuthorizationId);
      restates = {
        system: prior.identifierSystem,
        value: prior.identifierValue,
      };
    }

    const gid = (suffix: string) =>
      deterministicGuid(tenantId, `authorization:${row.id}:${suffix}`);
    const careSeq = practitioners.map((_, i) => i + 1);
    const diagSeq = diagnoses.map((_, i) => i + 1);

    const input: PriorAuthorizationInput = {
      environment,
      claimType: row.claimType,
      senderLicence,
      payerLicence,
      sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
      destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
      identifier: { system: row.identifierSystem, value: row.identifierValue },
      patient: {
        identifierValue: identity,
        birthDate: dateOnly(customer.date_of_birth),
      },
      coverage: { memberId: coverage.memberIdEnc },
      encounter: {
        classCode: usable(
          NPHIES_CLAIM_ELEMENTS.ENCOUNTER_CLASS_AMBULATORY,
          environment,
        ),
        classSystem: usable(
          NPHIES_CLAIM_ELEMENTS.ENCOUNTER_CLASS_SYSTEM,
          environment,
        ),
        periodStart: `${serviceDate}T00:00:00Z`,
      },
      careTeam: practitioners.map((p, i) => ({
        sequence: i + 1,
        practitioner: { system: p.system, value: p.value },
      })),
      diagnoses: diagnoses.map((d, i) => ({
        sequence: i + 1,
        system: d.system,
        code: d.code,
      })),
      items: items.map((i) => ({
        sequence: i.sequence,
        productOrService: { system: i.system, code: i.code },
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        factor: i.factor,
        tax: i.tax,
        net: i.net,
        currency: i.currency,
        servicedStart: i.servicedStart,
        careTeamSequence: careSeq,
        diagnosisSequence: diagSeq,
      })),
      restates,
      preAuthRef: row.preAuthRef ?? undefined,
      ids: {
        bundleId: gid('bundle'),
        messageHeaderId: gid('header'),
        claimId: gid('claim'),
        patientId: gid('patient'),
        providerId: gid('provider'),
        insurerId: gid('insurer'),
        coverageId: gid('coverage'),
        encounterId: gid('encounter'),
        practitionerIds: practitioners.map((_, i) => gid(`practitioner:${i}`)),
      },
      timestamp: now,
    };
    try {
      return buildPriorAuthorizationRequest(input);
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
      return invalid('The authorization cannot be built from the stored data.');
    }
    return e;
  }

  private claimTypeOrRefuse(value: string): ClaimType {
    try {
      return assertClaimTypeAllowed(value);
    } catch (e) {
      if (e instanceof ClaimTypeRefusedError) {
        throw invalid(
          'Prior authorization supports the Professional, Dental and Vision claim types only.',
        );
      }
      throw e;
    }
  }

  /** The simulator is the only environment a message is built for until NPHIES confirms the contract (T063, OQ-NET-*). */
  private environmentOrRefuse(): 'simulated' | 'oba' | 'production' {
    const gateway = this.gateways.resolve();
    if (!gateway) {
      throw stateConflict('NPHIES is not enabled in this environment.');
    }
    if (gateway.environment !== 'simulated') {
      throw stateConflict(
        'Prior authorization messages are built for the simulator only until NPHIES confirms the contract.',
      );
    }
    return gateway.environment;
  }

  private identifierFor(tenantId: string, seed: string): string {
    return `PA-${sha256Hex(Buffer.from(`${tenantId}:${seed}`)).slice(0, 24)}`;
  }

  private async validateLines(items: AuthorizationItemInput[]): Promise<
    Array<{
      sequence: number;
      codeId: string;
      quantity: number;
      unitPrice: number;
      factor: number;
      tax: number;
      net: number;
      servicedStart: string | null;
    }>
  > {
    if (!Array.isArray(items) || items.length === 0) {
      throw invalid('At least one service is required.');
    }
    if (items.length > MAX_ITEMS) {
      throw invalid(`At most ${MAX_ITEMS} services are allowed.`);
    }
    return items.map((i, idx) => {
      if (!isUuid(i.codeId))
        throw invalid(`Service ${idx + 1}: the code is invalid.`);
      const quantity = Number(i.quantity);
      const unitPrice = Number(i.unitPrice);
      const factor = i.factor === undefined ? 1 : Number(i.factor);
      const tax = i.tax === undefined ? 0 : Number(i.tax);
      if (!(quantity > 0) || !Number.isFinite(quantity)) {
        throw invalid(`Service ${idx + 1}: the quantity must be positive.`);
      }
      if (!(unitPrice >= 0) || !Number.isFinite(unitPrice)) {
        throw invalid(
          `Service ${idx + 1}: the unit price must not be negative.`,
        );
      }
      if (!(factor > 0) || !Number.isFinite(factor)) {
        throw invalid(`Service ${idx + 1}: the factor must be positive.`);
      }
      if (!(tax >= 0) || !Number.isFinite(tax)) {
        throw invalid(`Service ${idx + 1}: the tax must not be negative.`);
      }
      if (i.servicedStart !== undefined && i.servicedStart !== null) {
        if (
          !DATE_RE.test(i.servicedStart) ||
          Number.isNaN(Date.parse(i.servicedStart))
        ) {
          throw invalid(
            `Service ${idx + 1}: the service date must be a real YYYY-MM-DD date.`,
          );
        }
      }
      return {
        sequence: idx + 1,
        codeId: i.codeId,
        quantity,
        unitPrice,
        factor,
        tax,
        // net = (quantity x unit price) x factor + tax (V2.7 §3.5), to two decimals
        net: money2(quantity * unitPrice * factor + tax),
        servicedStart: i.servicedStart ?? null,
      };
    });
  }

  private async insertItems(
    m: DataSource['manager'],
    tenantId: string,
    authorizationId: string,
    lines: Awaited<ReturnType<AuthorizationService['validateLines']>>,
    currency: string,
  ): Promise<void> {
    for (const l of lines) {
      await m.query(
        `INSERT INTO nphies_authorization_items ("tenantId", authorization_id, sequence, code_id, quantity, unit_price, factor, tax, net, currency, service_period_start)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          tenantId,
          authorizationId,
          l.sequence,
          l.codeId,
          l.quantity,
          l.unitPrice,
          l.factor,
          l.tax,
          l.net,
          currency,
          l.servicedStart,
        ],
      );
    }
  }

  private async assertCodesExist(codeIds: string[]): Promise<void> {
    const unique = [...new Set(codeIds)];
    const rows = await this.dataSource.query(
      `SELECT id FROM nphies_codes WHERE id = ANY($1) AND is_active = true`,
      [unique],
    );
    if (rows.length !== unique.length) {
      throw invalid('A service code is unknown or no longer active.');
    }
  }

  private async validateCodeIds(
    ids: string[] | undefined,
    label: string,
  ): Promise<string[]> {
    const list = ids ?? [];
    if (list.some((i) => !isUuid(i)))
      throw invalid(`A ${label} code is invalid.`);
    if (list.length > MAX_ITEMS) throw invalid(`Too many ${label} codes.`);
    if (list.length > 0) await this.assertCodesExist(list);
    return list;
  }

  private async validatePractitioners(
    tenantId: string,
    ids: string[] | undefined,
  ): Promise<string[]> {
    const list = ids ?? [];
    if (list.some((i) => !isUuid(i)))
      throw invalid('A practitioner is invalid.');
    if (list.length === 0) return [];
    const rows = await this.practitionerRows(tenantId, list);
    if (rows.length !== new Set(list).size) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PRACTITIONER_NOT_FOUND,
        'A practitioner was not found or has no licence recorded.',
      );
    }
    return list;
  }

  private async practitionerRows(
    tenantId: string,
    ids: string[],
  ): Promise<Array<{ id: string; system: string; value: string }>> {
    const rows: Json[] = await this.dataSource.query(
      `SELECT id, practitioner_licence_system, practitioner_licence_value FROM nphies_practitioner_identities
        WHERE "tenantId" = $1 AND id = ANY($2) AND practitioner_licence_value IS NOT NULL AND practitioner_licence_system IS NOT NULL`,
      [tenantId, [...new Set(ids)]],
    );
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is Json => !!r)
      .map((r) => ({
        id: r.id,
        system: r.practitioner_licence_system,
        value: r.practitioner_licence_value,
      }));
  }

  private async codeRows(
    ids: string[],
  ): Promise<Array<{ id: string; system: string; code: string }>> {
    const rows: Json[] = await this.dataSource.query(
      `SELECT c.id, c.code, cs.uri FROM nphies_codes c JOIN nphies_code_systems cs ON cs.id = c.code_system_id WHERE c.id = ANY($1)`,
      [ids],
    );
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is Json => !!r)
      .map((r) => ({ id: r.id, system: r.uri, code: r.code }));
  }

  private async itemRows(
    tenantId: string,
    authorizationId: string,
  ): Promise<Array<AuthorizationItemView & { system: string; id: string }>> {
    const rows: Json[] = await this.dataSource.query(
      `SELECT i.id, i.sequence, i.code_id, i.quantity, i.unit_price, i.factor, i.tax, i.net, i.currency,
              to_char(i.service_period_start, 'YYYY-MM-DD') AS serviced_start, c.code, cs.uri AS system
         FROM nphies_authorization_items i
         JOIN nphies_codes c ON c.id = i.code_id
         JOIN nphies_code_systems cs ON cs.id = c.code_system_id
        WHERE i."tenantId" = $1 AND i.authorization_id = $2 ORDER BY i.sequence`,
      [tenantId, authorizationId],
    );
    return rows.map((r) => ({
      id: r.id,
      sequence: Number(r.sequence),
      codeId: r.code_id,
      code: r.code,
      system: r.system,
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      factor: Number(r.factor),
      tax: Number(r.tax),
      net: Number(r.net),
      currency: r.currency,
      servicedStart: r.serviced_start ?? null,
    }));
  }

  private async currencyOf(
    tenantId: string,
    authorizationId: string,
  ): Promise<string> {
    const rows = await this.dataSource.query(
      `SELECT currency FROM nphies_authorization_items WHERE "tenantId" = $1 AND authorization_id = $2 ORDER BY sequence LIMIT 1`,
      [tenantId, authorizationId],
    );
    return rows[0]?.currency ?? 'SAR';
  }

  private async licences(
    tenantId: string,
    row: NphiesAuthorization,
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

  /** `ClaimResponse.preAuthRef`: stable across restatements; read from the speaking adjudication, else the row. */
  private async preAuthRefOf(
    tenantId: string,
    row: NphiesAuthorization,
  ): Promise<string | null> {
    const rows = await this.dataSource.query(
      `SELECT pre_auth_ref FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'AUTHORIZATION' AND subject_id = $2 AND pre_auth_ref IS NOT NULL
        ORDER BY (processing_outcome = 'complete') DESC, received_at DESC, created_at DESC LIMIT 1`,
      [tenantId, row.id],
    );
    return rows[0]?.pre_auth_ref ?? row.preAuthRef ?? null;
  }

  private async latestCancelMessage(
    tenantId: string,
    row: NphiesAuthorization,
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
    row: NphiesAuthorization,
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

  private async cancelMessageByBundle(
    tenantId: string,
    environment: string,
    bundleId: string,
  ): Promise<NphiesMessage | null> {
    return this.dataSource
      .getRepository(NphiesMessage)
      .findOne({ where: { tenantId, environment, bundleId } });
  }

  private async toView(row: NphiesAuthorization): Promise<AuthorizationView> {
    const message = row.outboundMessageId
      ? await this.dataSource.getRepository(NphiesMessage).findOne({
          where: { id: row.outboundMessageId, tenantId: row.tenantId },
        })
      : null;
    const adjudicationRows: Json[] = await this.dataSource.query(
      `SELECT id, received_at, processing_outcome, adjudication_decision, adjudication_decision_code, pre_auth_ref,
              reissue_reason, error_codes, incomplete_response, totals
         FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'AUTHORIZATION' AND subject_id = $2
        ORDER BY (processing_outcome = 'complete') DESC, received_at DESC, created_at DESC LIMIT 1`,
      [row.tenantId, row.id],
    );
    const a = adjudicationRows[0];
    const reasonRows: Json[] = a
      ? await this.dataSource.query(
          `SELECT DISTINCT upper(split_part(rc, '-', 1)) AS category
             FROM nphies_adjudication_items i, unnest(i.reason_codes) rc
            WHERE i."tenantId" = $1 AND i.adjudication_id = $2`,
          [row.tenantId, a.id],
        )
      : [];
    const adjudication: AdjudicationView | null = a
      ? {
          id: a.id,
          receivedAt: a.received_at,
          processingOutcome: a.processing_outcome,
          decision: a.adjudication_decision,
          decisionCode: a.adjudication_decision_code,
          preAuthRef: a.pre_auth_ref,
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
    const cancelMessage = await this.latestCancelMessage(row.tenantId, row);
    const status = row.status as AuthorizationStatus;
    // Only an ADJUDICATED, complete, complete-by-the-rules response shows a decision.
    const decision =
      status === 'ADJUDICATED' &&
      adjudication &&
      !adjudication.incompleteResponse
        ? adjudication.decision
        : null;

    let errorCodes: string[] = adjudication?.errorCodes ?? [];
    if (status === 'ERROR' && errorCodes.length === 0 && message) {
      const body = await this.ledger.loadResponseBytes(
        row.tenantId,
        message.id,
      );
      if (body) errorCodes = parseClaimResponse(body).errorCodes.slice(0, 20);
    }

    return {
      id: row.id,
      versionNo: row.versionNo,
      rootAuthorizationId: row.rootAuthorizationId,
      relatedAuthorizationId: row.relatedAuthorizationId,
      customerId: row.customerId,
      coverageId: row.coverageId,
      payerId: row.payerId,
      environment: row.environment,
      claimType: row.claimType,
      identifierValue: row.identifierValue,
      status,
      displayState: displayStateOf(status, decision),
      decision,
      processingOutcome: adjudication?.processingOutcome ?? null,
      preAuthRef: adjudication?.preAuthRef ?? row.preAuthRef,
      items: (await this.itemRows(row.tenantId, row.id)).map(
        ({ system: _s, id: _i, ...rest }) => rest,
      ),
      adjudication,
      messageState: message?.state ?? null,
      cancelState: cancelMessage?.state ?? null,
      errorCodes,
      createdAt: row.createdAt,
    };
  }

  private async load(
    tenantId: string,
    id: string,
  ): Promise<NphiesAuthorization> {
    const row = isUuid(id)
      ? await this.dataSource
          .getRepository(NphiesAuthorization)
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
  ): Promise<NphiesAuthorization | null> {
    return this.dataSource.getRepository(NphiesAuthorization).findOne({
      where: {
        tenantId,
        environment,
        identifierSystem: system,
        identifierValue: value,
      },
    });
  }

  private async loadCustomer(
    tenantId: string,
    customerId: string,
  ): Promise<Customer> {
    const row = isUuid(customerId)
      ? await this.dataSource
          .getRepository(Customer)
          .findOne({ where: { id: customerId, tenant: { id: tenantId } } })
      : null;
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CUSTOMER_NOT_FOUND,
        'Customer not found.',
      );
    }
    return row;
  }

  private async loadCoverage(
    tenantId: string,
    customerId: string,
    coverageId: string,
  ): Promise<InsuranceCoverage> {
    const row = isUuid(coverageId)
      ? await this.dataSource
          .getRepository(InsuranceCoverage)
          .findOne({ where: { id: coverageId, customerId, tenantId } })
      : null;
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.COVERAGE_NOT_FOUND,
        'Coverage not found.',
      );
    }
    return row;
  }

  private async assertBranch(
    tenantId: string,
    branchId: string,
  ): Promise<void> {
    const rows = isUuid(branchId)
      ? await this.dataSource.query(
          `SELECT 1 FROM branches WHERE id = $1 AND "tenantId" = $2`,
          [branchId, tenantId],
        )
      : [];
    if (rows.length === 0) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.BRANCH_MISMATCH,
        'Branch not found.',
      );
    }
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

function assertClaimTypeAllowedSafe(value: string): void {
  try {
    assertClaimTypeAllowed(value);
  } catch {
    throw invalid('This authorization has a claim type that is out of scope.');
  }
}

const dateOnly = (v: unknown): string | undefined => {
  if (!v) return undefined;
  if (typeof v === 'string') return v.slice(0, 10);
  return (v as Date).toISOString().slice(0, 10);
};
