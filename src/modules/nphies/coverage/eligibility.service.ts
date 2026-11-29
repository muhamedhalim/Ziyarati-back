import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { Customer } from '../../../entities/CRM/Customer';
import { InsuranceCoverage } from '../../../entities/Nphies/InsuranceCoverage';
import { NphiesEligibilityCheck } from '../../../entities/Nphies/NphiesEligibilityCheck';
import { NphiesMessage } from '../../../entities/Nphies/NphiesMessage';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NphiesProviderProfileService } from '../config/provider-profile.service';
import {
  ELIGIBILITY_PURPOSES,
  EligibilityPurpose,
  buildEligibilityRequest,
} from '../fhir/builders/eligibility-request.builder';
import { ContractUnavailableError } from '../fhir/nphies-contract.v2_7';
import {
  ParsedEligibilityResponse,
  parseEligibilityResponse,
} from '../fhir/parsers/eligibility-response.parser';
import { SerializationError } from '../fhir/serialization';
import {
  NphiesLedgerService,
  deterministicGuid,
  returnedRows,
} from '../messaging/nphies-ledger.service';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';

/** Audit actions (additive, Principle XX). Identifiers and statuses only: no member id, identity number or payload. */
export const NPHIES_ELIGIBILITY_AUDIT = {
  STARTED: 'nphies.eligibility.start',
  MANUAL_VERIFICATION: 'nphies.eligibility.manual_verification',
} as const;

/**
 * The ONE key of the check's `flags` jsonb that the manual-verification note owns (T101, D-P3-02, owner decision 2).
 * `flags` also carries system-managed request flags (newborn and transfer, V2.7 section 7.1.1): the note is written with
 * `jsonb_set` on this key alone, so every other key stays byte for byte as it was, and a `flags` that is not a JSON
 * object is refused rather than rewritten. A later, additive migration may move the note to its own columns; nothing
 * outside this file reads it.
 */
export const MANUAL_VERIFICATION_FLAG = 'manualVerification' as const;

/** 1 to 120 characters, none of them a control character (`\p{Cc}`: no line break, no NUL, no DEL). */
const MANUAL_REFERENCE_RE = /^\P{Cc}{1,120}$/u;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export interface ManualVerificationNote {
  byUserId: string;
  at: string;
  reference: string;
}

/**
 * The note stored in `flags`, validated on read: exactly `{ byUserId (uuid), at (ISO instant), reference }`. Anything
 * else under the namespace (a hand-edited or foreign value) is NOT shown as a manual verification.
 */
export function readManualVerification(
  flags: unknown,
): ManualVerificationNote | null {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const note = (flags as Record<string, unknown>)[MANUAL_VERIFICATION_FLAG];
  if (!note || typeof note !== 'object' || Array.isArray(note)) return null;
  const n = note as Record<string, unknown>;
  if (Object.keys(n).sort().join(',') !== 'at,byUserId,reference') return null;
  if (typeof n.byUserId !== 'string' || !isUuid(n.byUserId)) return null;
  if (
    typeof n.at !== 'string' ||
    !ISO_INSTANT_RE.test(n.at) ||
    Number.isNaN(Date.parse(n.at))
  ) {
    return null;
  }
  if (typeof n.reference !== 'string' || !MANUAL_REFERENCE_RE.test(n.reference))
    return null;
  return { byUserId: n.byUserId, at: n.at, reference: n.reference };
}

/**
 * The synthetic endpoints of the simulator. The real endpoint strings of OBA and production are UNKNOWN (OQ-NET-*),
 * so no other environment builds a message here.
 */
export const SIMULATED_SOURCE_ENDPOINT = 'https://simulated.test/provider';
export const SIMULATED_DESTINATION_ENDPOINT = 'https://simulated.test/payer';

export interface StartEligibilityInput {
  customerId: string;
  coverageId?: string;
  payerId?: string;
  purpose: EligibilityPurpose;
  /** YYYY-MM-DD; today (UTC) when omitted. */
  serviceDate?: string;
  branchId?: string;
}

export interface ManualVerificationInput {
  /** Where the staff member verified the coverage (a call reference, a portal reference). Not free clinical text. */
  reference: string;
}

export interface EligibilityView {
  id: string;
  customerId: string;
  coverageId: string | null;
  payerId: string;
  environment: string;
  purpose: string;
  serviceDate: string;
  status: string;
  outcomeCode: string | null;
  siteEligibilityCode: string | null;
  inforce: boolean | null;
  benefitSummary: unknown;
  errorCodes: string[];
  /** State of the outbound message, so the UI can say "checking" rather than "failed". */
  messageState: string | null;
  /** Set when staff recorded a verification outside NPHIES. It never means COMPLETE. */
  manualVerification: ManualVerificationNote | null;
  createdAt: Date;
}

const REFUSAL_REASONS = [
  'NO_USABLE_CREDENTIAL',
  'TRANSMISSION_DISABLED',
  'ENVIRONMENT_MISMATCH',
  'OBA_MODE_NOT_CONFIRMED',
];

const invalid = (message: string) =>
  nphiesError(
    ErrorCode.BAD_REQUEST,
    NPHIES_REASON.ELIGIBILITY_INVALID,
    message,
  );

const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.ELIGIBILITY_NOT_FOUND,
    'Eligibility check not found.',
  );

const dateOnly = (v: unknown): string | undefined => {
  if (!v) return undefined;
  if (typeof v === 'string') return v.slice(0, 10);
  return (v as Date).toISOString().slice(0, 10);
};

/**
 * Eligibility (spec 020, tasks T099 and T101; data-model D1 and S1; V2.7 §6.4: eligibility is NEVER polled).
 *
 *   start    -> check row DRAFT -> frozen message persisted by the ledger (one transaction: bytes, ids, outbox) -> SUBMITTED.
 *               The same Idempotency-Key always returns the same check and never a second message.
 *   worker   -> `NphiesTransmitService` sends the exact bytes; an unknown outcome is an exact resend, bounded, then
 *               STALLED. This service only READS the outcome (`applyOutcomeForMessage`) and mirrors it on the check.
 *
 * Every query names the tenant and a foreign id is a 404. The member id and the identity number never leave this
 * service except inside the frozen, encrypted message. Nothing is logged but identifiers and states.
 */
@Injectable()
export class EligibilityService {
  private readonly logger = new Logger('NphiesEligibility');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly profiles: NphiesProviderProfileService,
    private readonly gateways: NphiesGatewayFactory,
    private readonly audit: ActivityAuditService,
  ) {}

  async start(
    tenantId: string,
    actorUserId: string | null,
    input: StartEligibilityInput,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<{ check: EligibilityView; created: boolean }> {
    if (!ELIGIBILITY_PURPOSES.includes(input.purpose)) {
      throw invalid('The purpose must be discovery, validation or benefits.');
    }
    const gateway = this.gateways.resolve();
    if (!gateway) {
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.ELIGIBILITY_STATE,
        'NPHIES is not enabled in this environment. Record a verification outside NPHIES instead.',
        {},
        HttpStatus.CONFLICT,
      );
    }
    const environment = gateway.environment;
    if (environment !== 'simulated') {
      // The sender identity and the endpoint strings of OBA and production are not confirmed (T063, OQ-NET-*).
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.ELIGIBILITY_STATE,
        'Eligibility messages are built for the simulator only until NPHIES confirms the contract.',
        {},
        HttpStatus.CONFLICT,
      );
    }

    const customer = await this.loadCustomer(tenantId, input.customerId);
    const coverage = input.coverageId
      ? await this.loadCoverage(tenantId, customer.id, input.coverageId)
      : null;
    if (input.purpose !== 'discovery' && !coverage) {
      throw invalid(
        `A coverage is required for the "${input.purpose}" purpose.`,
      );
    }
    if (input.purpose === 'discovery' && coverage) {
      throw invalid('A discovery request carries no coverage.');
    }
    const payerId = coverage?.payerId ?? input.payerId;
    if (!payerId || !isUuid(payerId)) throw invalid('A payer is required.');
    if (coverage && input.payerId && input.payerId !== coverage.payerId) {
      throw invalid('The payer does not match the coverage.');
    }
    if (input.branchId) await this.assertBranch(tenantId, input.branchId);
    const serviceDate = input.serviceDate ?? now.toISOString().slice(0, 10);

    const identity = customer.national_id;
    if (!identity) {
      throw invalid(
        'The customer has no identity number; eligibility needs one.',
      );
    }

    const profile = await this.profiles.resolveForBranch(
      tenantId,
      environment,
      input.branchId ?? null,
    );
    const payer = await this.loadPayer(
      tenantId,
      profile.id,
      payerId,
      environment,
    );

    const bundleId = deterministicGuid(
      tenantId,
      `eligibility:${idempotencyKey}`,
    );
    const existing = await this.findByBundle(tenantId, environment, bundleId);
    if (existing) {
      // The same key must mean the same request; a different one is a client bug, never an answer to reuse.
      const same =
        existing.customerId === customer.id &&
        (existing.coverageId ?? null) === (coverage?.id ?? null) &&
        existing.payerId === payerId &&
        existing.purpose === input.purpose &&
        (!input.serviceDate ||
          dateOnly(existing.serviceDate) === input.serviceDate);
      if (!same) {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.ELIGIBILITY_STATE,
          'The Idempotency-Key was already used for a different eligibility request.',
          {},
          HttpStatus.CONFLICT,
        );
      }
      return { check: await this.toView(existing), created: false };
    }

    const checkRepo = this.dataSource.getRepository(NphiesEligibilityCheck);
    const draft = await checkRepo.save(
      checkRepo.create({
        tenantId,
        branchId: input.branchId ?? null,
        providerProfileId: profile.id,
        customerId: customer.id,
        coverageId: coverage?.id ?? null,
        payerId,
        environment,
        purpose: input.purpose,
        serviceDate,
        flags: {},
        status: 'DRAFT',
        errorCodes: [],
      }),
    );

    const id = (suffix: string) =>
      deterministicGuid(tenantId, `eligibility:${idempotencyKey}:${suffix}`);
    let built;
    try {
      built = buildEligibilityRequest({
        environment,
        purpose: input.purpose,
        senderLicence: profile.licenceValue,
        payerLicence: payer.licenceValue,
        sourceEndpoint: SIMULATED_SOURCE_ENDPOINT,
        destinationEndpoint: SIMULATED_DESTINATION_ENDPOINT,
        servicedDate: serviceDate,
        patient: {
          identifierValue: identity,
          birthDate: dateOnly(customer.date_of_birth),
        },
        coverage: coverage ? { memberId: coverage.memberIdEnc } : undefined,
        ids: {
          bundleId,
          messageHeaderId: id('header'),
          requestId: id('request'),
          patientId: id('patient'),
          providerId: id('provider'),
          insurerId: id('insurer'),
          coverageId: id('coverage'),
        },
        timestamp: now,
      });
    } catch (e) {
      await checkRepo.delete({ id: draft.id, tenantId });
      if (
        e instanceof SerializationError ||
        e instanceof ContractUnavailableError
      ) {
        throw invalid(
          'The eligibility request cannot be built from the stored data.',
        );
      }
      throw e;
    }

    let outcome;
    try {
      outcome = await this.ledger.createOutbound({
        tenantId,
        providerProfileId: profile.id,
        environment,
        eventCode: 'eligibility-request',
        bundle: built.bundle,
        bytes: built.bytes,
        bundleId: built.bundleId,
        messageHeaderId: built.messageHeaderId,
        correlationId: draft.id,
        createdByUserId: actorUserId,
      });
    } catch (e) {
      await checkRepo.delete({ id: draft.id, tenantId });
      throw e;
    }
    if (!outcome.created) {
      // Lost a race on the same key: the winner's check is the answer; ours was never submitted.
      await checkRepo.delete({ id: draft.id, tenantId });
      const winner = await this.findByBundle(tenantId, environment, bundleId);
      if (!winner) throw notFound();
      return { check: await this.toView(winner), created: false };
    }

    await this.dataSource.query(
      `UPDATE nphies_eligibility_checks SET outbound_message_id = $3, status = 'SUBMITTED', updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND status = 'DRAFT'`,
      [draft.id, tenantId, outcome.message.id],
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_ELIGIBILITY_AUDIT.STARTED,
      entityType: 'NphiesEligibilityCheck',
      entityId: draft.id,
      actorUserId,
      branchId: input.branchId ?? null,
      after: { purpose: input.purpose, payerId, environment },
    });
    // The worker may already have the outcome (a fast simulator): read it now so the answer is not one poll behind.
    await this.refresh(tenantId, draft.id);
    return { check: await this.get(tenantId, draft.id), created: true };
  }

  /** One check of this tenant, with its outcome mirrored from the ledger first. */
  async get(tenantId: string, id: string): Promise<EligibilityView> {
    const row = await this.load(tenantId, id);
    if (['SUBMITTED', 'OUTCOME_UNKNOWN'].includes(row.status)) {
      await this.refresh(tenantId, id);
      return this.toView(await this.load(tenantId, id));
    }
    return this.toView(row);
  }

  /**
   * Called by the worker after a transmit: mirrors the message outcome on the check that owns it. A message that
   * belongs to no eligibility check is ignored. Never throws into the job: the ledger is already correct.
   */
  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    try {
      const row = await this.dataSource
        .getRepository(NphiesEligibilityCheck)
        .findOne({ where: { tenantId, outboundMessageId: messageId } });
      if (row) await this.refresh(tenantId, row.id);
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
   * Staff recorded that the coverage was verified OUTSIDE NPHIES (T101). It is only a note: who, when, a reference.
   * It never changes the status, so it never produces COMPLETE, and the check keeps showing what NPHIES said.
   */
  async recordManualVerification(
    tenantId: string,
    actorUserId: string,
    id: string,
    input: ManualVerificationInput,
  ): Promise<EligibilityView> {
    const row = await this.load(tenantId, id);
    const reference = input.reference?.trim();
    if (!reference) throw invalid('A reference is required.');
    if (!MANUAL_REFERENCE_RE.test(reference)) {
      throw invalid(
        'The reference must be 1 to 120 printable characters with no line break.',
      );
    }
    if (!(await this.manualAllowed(tenantId, row))) {
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.ELIGIBILITY_STATE,
        'A manual verification is possible only after an error, an unknown outcome, or while NPHIES is disabled.',
        {},
        HttpStatus.CONFLICT,
      );
    }
    const manualVerification: ManualVerificationNote = {
      byUserId: actorUserId,
      at: new Date().toISOString(),
      reference,
    };
    // Only the owned key is set; a `flags` that is not an object matches no row and is refused, never rewritten.
    const written: Array<{ id: string }> = returnedRows(
      await this.dataSource.query(
        `UPDATE nphies_eligibility_checks
            SET flags = jsonb_set(flags, '{${MANUAL_VERIFICATION_FLAG}}', $3::jsonb, true), updated_at = now()
          WHERE id = $1 AND "tenantId" = $2 AND jsonb_typeof(flags) = 'object'
        RETURNING id`,
        [id, tenantId, JSON.stringify(manualVerification)],
      ),
    );
    if (written.length === 0) {
      throw nphiesError(
        ErrorCode.CONFLICT,
        NPHIES_REASON.ELIGIBILITY_STATE,
        'The check cannot take a manual verification note.',
        {},
        HttpStatus.CONFLICT,
      );
    }
    // The audit row keeps what the note replaced, so a second verification never erases the first from the record.
    const previous = readManualVerification(row.flags);
    await this.audit.record({
      tenantId,
      action: NPHIES_ELIGIBILITY_AUDIT.MANUAL_VERIFICATION,
      entityType: 'NphiesEligibilityCheck',
      entityId: id,
      actorUserId,
      branchId: row.branchId,
      before: previous ? { ...previous } : undefined,
      after: { reference: manualVerification.reference, status: row.status },
    });
    return this.toView(await this.load(tenantId, id));
  }

  // --- internals -------------------------------------------------------------------------------------------------

  /** Mirrors the message state and response on the check (compare-and-set; COMPLETE and ERROR are final). */
  private async refresh(tenantId: string, id: string): Promise<void> {
    const row = await this.load(tenantId, id);
    if (!row.outboundMessageId) return;
    if (!['DRAFT', 'SUBMITTED', 'OUTCOME_UNKNOWN'].includes(row.status)) return;
    const message = await this.ledger.get(tenantId, row.outboundMessageId);
    if (!message) return;

    let next: {
      status: string;
      outcomeCode: string | null;
      site: string | null;
      inforce: boolean | null;
      benefits: unknown;
      errorCodes: string[];
    } | null = null;

    if (message.state === 'OUTCOME_UNKNOWN' || message.state === 'STALLED') {
      next = {
        status: 'OUTCOME_UNKNOWN',
        outcomeCode: null,
        site: null,
        inforce: null,
        benefits: null,
        errorCodes: [],
      };
    } else if (message.state === 'REJECTED' || message.state === 'DELIVERED') {
      const bytes = await this.ledger.loadResponseBytes(tenantId, message.id);
      const parsed: ParsedEligibilityResponse = bytes
        ? parseEligibilityResponse(bytes)
        : parseEligibilityResponse('');
      if (
        message.state === 'DELIVERED' &&
        message.responseCode === 'ok' &&
        parsed.found &&
        parsed.outcome === 'complete'
      ) {
        next = {
          status: 'COMPLETE',
          outcomeCode: 'complete',
          site: parsed.siteEligibility?.code ?? null,
          inforce: parsed.inforce,
          benefits: parsed.benefits,
          errorCodes: [],
        };
      } else if (
        message.state === 'REJECTED' ||
        (message.responseCode && message.responseCode !== 'ok') ||
        parsed.outcome === 'error'
      ) {
        next = {
          status: 'ERROR',
          outcomeCode: parsed.outcome,
          site: null,
          inforce: null,
          benefits: null,
          errorCodes: parsed.errorCodes.slice(0, 20),
        };
      } else {
        // A delivered answer that is not final (queued, partial, unreadable). Eligibility is not polled (§6.4).
        next = {
          status: 'OUTCOME_UNKNOWN',
          outcomeCode: parsed.outcome,
          site: null,
          inforce: null,
          benefits: null,
          errorCodes: [],
        };
      }
    }
    if (
      !next ||
      (next.status === row.status && next.status === 'OUTCOME_UNKNOWN')
    )
      return;

    const changed: Array<{ id: string }> = await this.dataSource.query(
      `UPDATE nphies_eligibility_checks
          SET status = $3, outcome_code = $4, site_eligibility_code = $5, inforce = $6,
              benefit_summary = $7::jsonb, error_codes = $8, updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND status IN ('DRAFT','SUBMITTED','OUTCOME_UNKNOWN')
      RETURNING id`,
      [
        id,
        tenantId,
        next.status,
        next.outcomeCode,
        next.site,
        next.inforce,
        next.benefits === null ? null : JSON.stringify(next.benefits),
        next.errorCodes,
      ],
    );
    const updated = returnedRows(changed);
    if (next.status === 'COMPLETE' && updated.length > 0 && row.coverageId) {
      await this.mirrorOnCoverage(tenantId, row, next.inforce);
    }
    this.logger.log(
      JSON.stringify({ checkId: id, status: next.status, event: 'MIRRORED' }),
    );
  }

  /**
   * A completed check verifies the coverage it checked, unless the coverage was edited after the check started
   * (the edit already reset it to UNVERIFIED, and that fact is newer).
   */
  private async mirrorOnCoverage(
    tenantId: string,
    row: NphiesEligibilityCheck,
    inforce: boolean | null,
  ): Promise<void> {
    const status =
      inforce === true ? 'ACTIVE' : inforce === false ? 'INACTIVE' : null;
    await this.dataSource.query(
      `UPDATE insurance_coverages
          SET last_eligibility_check_id = $3,
              status = COALESCE($4, status),
              updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND updated_at <= $5`,
      [row.coverageId, tenantId, row.id, status, row.createdAt],
    );
  }

  private async manualAllowed(
    tenantId: string,
    row: NphiesEligibilityCheck,
  ): Promise<boolean> {
    if (row.status === 'ERROR' || row.status === 'OUTCOME_UNKNOWN') return true;
    if (row.status === 'COMPLETE') return false;
    // DRAFT or SUBMITTED: only while the message cannot be sent (NPHIES disabled here, or a switch refuses it).
    if (!this.gateways.resolve()) return true;
    if (!row.outboundMessageId) return false;
    const held = await this.dataSource.query(
      `SELECT 1 FROM nphies_message_events
        WHERE "tenantId" = $1 AND message_id = $2 AND reason_code = ANY($3) LIMIT 1`,
      [tenantId, row.outboundMessageId, REFUSAL_REASONS],
    );
    return held.length > 0;
  }

  private async toView(row: NphiesEligibilityCheck): Promise<EligibilityView> {
    const message = row.outboundMessageId
      ? await this.dataSource.getRepository(NphiesMessage).findOne({
          where: { id: row.outboundMessageId, tenantId: row.tenantId },
        })
      : null;
    return {
      id: row.id,
      customerId: row.customerId,
      coverageId: row.coverageId,
      payerId: row.payerId,
      environment: row.environment,
      purpose: row.purpose,
      serviceDate: dateOnly(row.serviceDate) ?? '',
      status: row.status,
      outcomeCode: row.outcomeCode,
      siteEligibilityCode: row.siteEligibilityCode,
      inforce: row.inforce,
      benefitSummary: row.benefitSummary,
      errorCodes: row.errorCodes ?? [],
      messageState: message?.state ?? null,
      manualVerification: readManualVerification(row.flags),
      createdAt: row.createdAt,
    };
  }

  private async load(
    tenantId: string,
    id: string,
  ): Promise<NphiesEligibilityCheck> {
    const row = isUuid(id)
      ? await this.dataSource
          .getRepository(NphiesEligibilityCheck)
          .findOne({ where: { id, tenantId } })
      : null;
    if (!row) throw notFound();
    return row;
  }

  private async findByBundle(
    tenantId: string,
    environment: string,
    bundleId: string,
  ): Promise<NphiesEligibilityCheck | null> {
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `SELECT c.id FROM nphies_eligibility_checks c
         JOIN nphies_messages m ON m.id = c.outbound_message_id AND m."tenantId" = c."tenantId"
        WHERE c."tenantId" = $1 AND m.environment = $2 AND m.bundle_id::text = $3`,
      [tenantId, environment, bundleId],
    );
    return rows.length > 0 ? this.load(tenantId, rows[0].id) : null;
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
  private async loadPayer(
    tenantId: string,
    profileId: string,
    payerId: string,
    environment: string,
  ): Promise<{ licenceValue: string }> {
    const rows: Array<{ licence_value: string }> = await this.dataSource.query(
      `SELECT p.licence_value FROM nphies_payers p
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
    return { licenceValue: rows[0].licence_value };
  }
}
