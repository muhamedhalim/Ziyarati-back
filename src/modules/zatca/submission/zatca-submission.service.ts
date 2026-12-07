import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';

import { isUniqueViolation } from '../../../common/errors/typeorm-error.mapper';
import { toCents } from '../../../common/utils/money.util';
import { Invoice } from '../../../entities/Payments/Invoice';
import { TenantTaxProfile } from '../../../entities/Payments/TenantTaxProfile';
import { TenantTaxProfileVersion } from '../../../entities/Payments/TenantTaxProfileVersion';
import { ZatcaConnectedAccount } from '../../../entities/Zatca/ZatcaConnectedAccount';
import { ZatcaDevice } from '../../../entities/Zatca/ZatcaDevice';
import {
  ZatcaDocument,
  type ZatcaDocumentStatus,
} from '../../../entities/Zatca/ZatcaDocument';
import {
  enqueueZatcaArtifacts,
  enqueueZatcaSubmit,
  recordDocumentEvent,
} from '../documents/zatca-document.hooks';
import {
  buildSimplifiedCreditNote,
  buildSimplifiedInvoice,
  ZatcaBuildError,
  type ZatcaPayload,
} from '../documents/zatca-payload.builder';
import { freezeCreditFigures } from '../documents/zatca-credit-figures';
import {
  settleDependent,
  settleDependents,
} from '../documents/zatca-dependencies';
import { kindOf } from '../documents/zatca-kind';
import { hasPrintableQr } from '../documents/zatca-print-state';
import { requestRenders } from '../documents/zatca-render-request';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import { WafeqConfigError } from '../wafeq/wafeq-zatca.errors';
import type {
  WafeqAccountContext,
  WafeqDocumentDetail,
  WafeqDocumentKind,
  WafeqDocumentSummary,
  WafeqResponse,
} from '../wafeq/wafeq-zatca.types';
import { ZatcaConfig } from '../zatca.config';
import {
  classifyRefusal,
  classifyReport,
  classifyStatus,
  sanitizeValidation,
  type ReportOutcome,
} from './outcome-classifier';

const SOON_MS = 5_000;
const DEVICE_RETRY_MS = 5 * 60_000;
const POLL_MS = 2 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** A job may arrive a moment before the database clock says its document is due. */
const CLOCK_SLACK_MS = 5_000;

type Lookup =
  | { kind: 'unavailable' }
  | { kind: 'absent' }
  /** The number is taken at the provider by a document that is not this one. */
  | { kind: 'conflict' }
  | {
      kind: 'found';
      outcome: ReportOutcome;
      response: WafeqResponse<WafeqDocumentDetail>;
    };

interface Route {
  device: ZatcaDevice;
  context: WafeqAccountContext;
}

/**
 * Files one document with ZATCA through Wafeq (spec 021, plan §D.4–D.6).
 *
 * The rules that must not be broken:
 *  - nothing is sent twice blindly: once a report has started, the provider is searched by our
 *    reference before anything is sent again, and an unanswered report waits out a quiet period;
 *  - one report in flight per device (a partial unique index is the lease);
 *  - every change is a compare-and-set on status and attempt, so a slow or duplicate worker cannot
 *    overwrite a newer answer, and a `REPORTED` document never changes status again;
 *  - the clinic, account, device and environment come from stored rows only.
 */
@Injectable()
export class ZatcaSubmissionService {
  private readonly logger = new Logger('ZatcaSubmission');

  constructor(
    private readonly dataSource: DataSource,
    private readonly client: WafeqZatcaClient,
    private readonly config: ZatcaConfig,
  ) {}

  /** How long an unanswered report may still be running, or not yet be listed. */
  get quietMs(): number {
    return 2 * this.config.timeoutMs;
  }

  /** Does whatever the document's state calls for now. Safe to call at any time, repeatedly. */
  async process(
    tenantId: string,
    documentId: string,
  ): Promise<ZatcaDocumentStatus | null> {
    const document = await this.find(tenantId, documentId);
    if (!document || this.config.mode === 'disabled') {
      return document?.status ?? null;
    }
    const due =
      !document.next_attempt_at ||
      document.next_attempt_at.getTime() <= Date.now() + CLOCK_SLACK_MS;
    switch (document.status) {
      case 'PENDING':
      case 'AWAITING_DEVICE':
        if (due) await this.send(document);
        break;
      case 'WAITING_DEPENDENCY':
        if (due) await this.checkDependency(document);
        break;
      case 'SUBMITTING':
        await this.expireLease(document);
        break;
      case 'UNKNOWN':
        await this.resolveUnknown(document);
        break;
      case 'SUBMITTED':
      case 'ERROR':
        if (due) await this.follow(document);
        break;
    }
    return (await this.find(tenantId, documentId))?.status ?? null;
  }

  /** A worker that died mid-report leaves a lease behind: what happened is unknown. */
  async expireLease(document: ZatcaDocument): Promise<void> {
    if (
      document.status !== 'SUBMITTING' ||
      !document.lease_expires_at ||
      document.lease_expires_at.getTime() > Date.now()
    ) {
      return;
    }
    await this.move(document, 'UNKNOWN', {
      status_reason: 'LEASE_EXPIRED',
      lease_expires_at: null,
      next_attempt_at: new Date(),
    });
  }

  /**
   * An invoice that was voided while it might have been filed, and turned out not to be: there is
   * nothing to report and nothing to credit.
   */
  async dropVoided(tenantId: string, documentId: string): Promise<void> {
    const document = await this.find(tenantId, documentId);
    if (!document) return;
    await this.move(document, 'CANCELLED', {
      status_reason: 'INVOICE_VOIDED',
      next_attempt_at: null,
    });
  }

  /** A credit note follows its invoice. One stuck behind a stopped invoice is loud. */
  private async checkDependency(note: ZatcaDocument): Promise<void> {
    const original = await this.original(note);
    const settled = await this.dataSource.transaction((manager) =>
      settleDependent(manager, note, original),
    );
    if (settled) return;
    const stuck = ['BLOCKED', 'FAILED', 'REJECTED'].includes(original.status);
    const reason = stuck ? 'ORIGINAL_STOPPED' : 'ORIGINAL_NOT_REPORTED';
    if (stuck && note.status_reason !== reason) {
      this.logger.error(
        `[zatca] ZATCA_CREDIT_NOTE_STUCK document=${note.id} tenant=${note.tenantId}`,
      );
    }
    await this.wait(note, reason);
  }

  private original(note: ZatcaDocument): Promise<ZatcaDocument> {
    return this.dataSource.getRepository(ZatcaDocument).findOneByOrFail({
      id: note.depends_on_document_id!,
      tenantId: note.tenantId,
    });
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  private async send(document: ZatcaDocument): Promise<void> {
    const account = await this.gate(document);
    if (!account) return;
    const route = await this.route(document, account);
    if (!route) {
      await this.move(document, 'AWAITING_DEVICE', {
        status_reason: 'NO_ACTIVE_DEVICE',
        next_attempt_at: after(DEVICE_RETRY_MS),
      });
      return;
    }

    if (isCreditNote(document)) {
      const figures = await this.dataSource.transaction((manager) =>
        freezeCreditFigures(manager, document),
      );
      if (!figures) {
        await this.move(document, 'NOT_REQUIRED', {
          status_reason: 'NOTHING_LEFT_TO_CREDIT',
          next_attempt_at: null,
        });
        return;
      }
      Object.assign(document, {
        credit_figures: figures,
        taxable_minor: figures.taxableCents,
        tax_minor: figures.taxCents,
        gross_minor: figures.totalCents,
      });
    }

    let payload: ZatcaPayload;
    try {
      payload = await this.payloadOf(document);
    } catch (err) {
      const reason =
        err instanceof ZatcaBuildError ? err.reason : 'BUILD_ERROR';
      if (reason === 'BUILD_ERROR') {
        this.logger.error(
          `[zatca] building document ${document.id} failed: ${(err as Error)?.name}`,
        );
      }
      await this.block(document, reason);
      return;
    }

    if (document.attempt_count > 0) {
      const earlier = await this.lookup(route.context, document);
      if (earlier.kind === 'unavailable') {
        return this.wait(document, 'PROVIDER_UNAVAILABLE');
      }
      if (earlier.kind === 'conflict') {
        return this.block(document, 'DUPLICATE_NUMBER');
      }
      // A refused earlier attempt does not hold the number: this is the corrected one.
      if (earlier.kind === 'found' && earlier.outcome.kind !== 'FAILED') {
        return this.apply(document, earlier.outcome, earlier.response);
      }
    }
    if (
      this.config.validateBeforeReport &&
      !(await this.agreesWithProvider(document, route.context, payload))
    ) {
      return;
    }

    const claimed = await this.claim(document, route.device, payload);
    if (!claimed) return;
    let response: WafeqResponse<WafeqDocumentDetail>;
    try {
      response = await this.client.reportDocument(
        route.context,
        kindOf(claimed),
        {
          ...payload,
          reference: claimed.id,
          metadata: {
            zt_doc: claimed.id,
            zt_attempt: String(claimed.attempt_count),
          },
        },
      );
    } catch (err) {
      // The client throws only before any request leaves this server.
      if (!(err instanceof WafeqConfigError)) throw err;
      return this.block(claimed, 'PROVIDER_CONFIG');
    }
    await this.apply(claimed, classifyReport(response), response);
    await this.wakeNext(claimed);
  }

  /**
   * The device is free again: the document that has waited longest for one gets a job now, so that
   * a patient's invoice does not wait for the next sweep (up to a minute) to become printable.
   */
  private async wakeNext(finished: ZatcaDocument): Promise<void> {
    const { tenantId, environment } = finished;
    await this.dataSource.transaction(async (manager) => {
      const documents = manager.getRepository(ZatcaDocument);
      const next = await documents.findOne({
        where: {
          tenantId,
          environment,
          status: 'PENDING',
          status_reason: 'DEVICE_BUSY',
        },
        order: { created_at: 'ASC', id: 'ASC' },
        select: { id: true },
      });
      if (!next) return;
      await documents.update(
        { id: next.id, tenantId, status: 'PENDING' },
        { next_attempt_at: new Date() },
      );
      await enqueueZatcaSubmit(
        manager,
        tenantId,
        next.id,
        `after-${finished.id}`,
      );
    });
  }

  /** Everything that must still be true. Returns the account to file under, or nothing. */
  private async gate(
    document: ZatcaDocument,
  ): Promise<ZatcaConnectedAccount | undefined> {
    const { tenantId, environment } = document;
    const invoice = await this.dataSource.getRepository(Invoice).findOne({
      where: { id: document.invoice_id, tenant: { id: tenantId } },
      select: { id: true, status: true, payment_status: true },
      withDeleted: true,
    });
    // A void is exactly what a credit note reports; it only drops an unfiled invoice.
    const credit = isCreditNote(document);
    if (!invoice || (!credit && invoice.status === 'VOID')) {
      await this.move(document, 'CANCELLED', {
        status_reason: 'INVOICE_VOIDED',
        next_attempt_at: null,
      });
      return undefined;
    }
    if (credit && (await this.original(document)).status !== 'REPORTED') {
      await this.move(document, 'WAITING_DEPENDENCY', {
        status_reason: 'ORIGINAL_NOT_REPORTED',
        next_attempt_at: new Date(),
      });
      return undefined;
    }
    const profile = await this.dataSource
      .getRepository(TenantTaxProfile)
      .findOne({ where: { tenantId } });
    const stopped =
      !credit && invoice.payment_status === 'INSURANCE'
        ? 'INSURANCE_HOLD'
        : profile?.zatca_stage.toLowerCase() !== environment
          ? 'ZATCA_STAGE_OFF'
          : undefined;
    if (stopped) {
      await this.block(document, stopped);
      return undefined;
    }
    try {
      this.config.apiKeyFor(environment);
    } catch {
      await this.wait(document, 'PROVIDER_UNAVAILABLE');
      return undefined;
    }
    const account = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOne({ where: { tenantId, environment, status: 'ACTIVE' } });
    if (!account) {
      await this.block(document, 'ACCOUNT_NOT_CONNECTED');
      return undefined;
    }
    const version = await this.version(document);
    // The taxpayer filed under must be the one the invoice was issued by.
    if (version.vat_number !== account.vat_number) {
      await this.block(document, 'ACCOUNT_VAT_MISMATCH');
      return undefined;
    }
    return account;
  }

  /** The branch's device, else the clinic-wide default one. */
  private async route(
    document: ZatcaDocument,
    account: ZatcaConnectedAccount,
  ): Promise<Route | undefined> {
    const devices = this.dataSource.getRepository(ZatcaDevice);
    const mine = {
      tenantId: document.tenantId,
      environment: document.environment,
      connected_account_id: account.id,
      status: 'ACTIVE' as const,
    };
    const device =
      (document.branch_id
        ? await devices.findOne({
            where: { ...mine, branch_id: document.branch_id },
          })
        : null) ??
      (await devices.findOne({ where: { ...mine, branch_id: IsNull() } }));
    if (!device) return undefined;
    return { device, context: contextOf(account, device) };
  }

  /** Built once and kept: a resend states exactly what the first attempt did. */
  private async payloadOf(document: ZatcaDocument): Promise<ZatcaPayload> {
    const stored = await this.dataSource.getRepository(ZatcaDocument).findOne({
      where: { id: document.id, tenantId: document.tenantId },
      select: { id: true, payload_enc: true },
    });
    if (stored?.payload_enc) return stored.payload_enc as ZatcaPayload;

    const invoice = await this.dataSource.getRepository(Invoice).findOneOrFail({
      where: { id: document.invoice_id, tenant: { id: document.tenantId } },
      select: {
        id: true,
        invoice_number: true,
        currency: true,
        issued_at: true,
        total_amount: true,
        buyer_tax_snapshot: true,
      },
      withDeleted: true,
    });
    const items: Array<{
      description: string;
      quantity: number;
      allocated_gross_amount: string;
      tax_category: 'S' | 'Z';
      tax_rate_bp: number;
      exemption_reason: string | null;
    }> = await this.dataSource.query(
      `SELECT "description", "quantity", "allocated_gross_amount", "tax_category",
              "tax_rate_bp", "exemption_reason"
         FROM "invoice_items"
        WHERE "invoiceId" = $1 AND "tenantId" = $2 AND "line_no" IS NOT NULL
        ORDER BY "line_no"`,
      [invoice.id, document.tenantId],
    );
    const version = await this.version(document);
    const buyer = invoice.buyer_tax_snapshot;
    const parties = {
      documentNumber: document.document_number,
      currency: invoice.currency,
      supplier: {
        legalNameAr: version.legal_name_ar,
        legalNameEn: version.legal_name_en,
        crNumber: version.cr_number,
        buildingNumber: version.building_number,
        street: version.street,
        additionalStreet: version.additional_street,
        district: version.district,
        city: version.city,
        postalCode: version.postal_code,
        province: version.province,
        countryCode: version.country_code,
      },
      buyer: buyer
        ? {
            name: buyer.name ?? null,
            identityType: buyer.identityType ?? null,
            identityNumber: buyer.identityNumber ?? null,
          }
        : null,
    };
    const figures = document.credit_figures;
    if (figures) {
      return buildSimplifiedCreditNote({
        ...parties,
        // The note is issued when the money went back (or the invoice was voided).
        issuedAt: document.created_at,
        totalCents: figures.totalCents,
        lines: figures.lines.map((line) => ({ ...line, quantity: 1 })),
        referenceDocumentNumber: document.reference_document_number!,
        paymentMeansCode: figures.paymentMeansCode,
        reason: figures.reason,
      });
    }
    return buildSimplifiedInvoice({
      ...parties,
      issuedAt: invoice.issued_at!,
      totalCents: toCents(invoice.total_amount),
      lines: items.map((item) => ({
        description: item.description,
        quantity: Number(item.quantity),
        grossCents: toCents(item.allocated_gross_amount),
        category: item.tax_category,
        rateBp: Number(item.tax_rate_bp),
        exemptionReason: item.exemption_reason,
      })),
    });
  }

  /**
   * The rollout guard: the provider's own totals must equal ours before anything is filed. Our
   * stored figures are the truth; a disagreement stops the document, it never changes them.
   */
  private async agreesWithProvider(
    document: ZatcaDocument,
    context: WafeqAccountContext,
    payload: ZatcaPayload,
  ): Promise<boolean> {
    const response = await this.client.validateDocument(
      context,
      kindOf(document),
      {
        ...payload,
        reference: document.id,
      },
    );
    if (response.ok && response.data) {
      const theirs = response.data;
      const same =
        halalas(theirs.calculated_total_amount_net) ===
          document.taxable_minor &&
        halalas(theirs.calculated_total_amount_tax) === document.tax_minor &&
        halalas(theirs.calculated_payable_amount_gross) ===
          document.gross_minor;
      if (!same) {
        this.logger.error(
          `[zatca] ZATCA_CALCULATION_MISMATCH document=${document.id} tenant=${document.tenantId}`,
        );
        await this.block(document, 'CALCULATION_MISMATCH');
      }
      return same;
    }
    if (response.outcomeUnknown) {
      await this.wait(document, 'PROVIDER_UNAVAILABLE');
      return false;
    }
    const refusal = classifyRefusal(response);
    await this.apply(
      document,
      refusal ?? { kind: 'REJECTED', reason: response.errorCode ?? 'INVALID' },
      response as WafeqResponse<unknown> as WafeqResponse<WafeqDocumentDetail>,
    );
    return false;
  }

  /**
   * Takes the lease: from here the document counts as possibly filed. The share lock on the invoice
   * orders this against a void, which holds the row exclusively.
   */
  private async claim(
    document: ZatcaDocument,
    device: ZatcaDevice,
    payload: ZatcaPayload,
  ): Promise<ZatcaDocument | undefined> {
    const sha256 = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    try {
      return await this.dataSource.transaction(async (manager) => {
        const [invoice]: Array<{ status: string }> = await manager.query(
          `SELECT "status" FROM "invoices" WHERE "id" = $1 AND "tenantId" = $2 FOR SHARE`,
          [document.invoice_id, document.tenantId],
        );
        const voided = !isCreditNote(document) && invoice?.status === 'VOID';
        if (!invoice || voided) return undefined;
        return this.move(
          document,
          'SUBMITTING',
          {
            device_id: device.id,
            payload_enc: payload,
            payload_sha256: sha256,
            attempt_count: document.attempt_count + 1,
            attempt_started_at: new Date(),
            lease_expires_at: after(this.quietMs),
            next_attempt_at: null,
            status_reason: null,
          },
          { manager, requestSha256: sha256 },
        );
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      await this.wait(document, 'DEVICE_BUSY', SOON_MS);
      return undefined;
    }
  }

  // ── Finding out ───────────────────────────────────────────────────────────

  private async resolveUnknown(document: ZatcaDocument): Promise<void> {
    const started = document.attempt_started_at ?? document.updated_at;
    if (Date.now() - started.getTime() < this.quietMs) return;
    const context = await this.contextFor(document);
    // Waits, so a document that cannot be asked about does not crowd the sweep.
    if (!context) return this.wait(document, document.status_reason);
    const found = await this.lookup(context, document);
    if (found.kind === 'unavailable') {
      return this.wait(document, document.status_reason ?? 'OUTCOME_UNKNOWN');
    }
    if (found.kind === 'conflict') {
      return this.block(document, 'DUPLICATE_NUMBER');
    }
    if (found.kind === 'found') {
      return this.apply(document, found.outcome, found.response);
    }
    // The provider said the number is taken, yet shows nothing under this account.
    if (document.status_reason === 'DUPLICATE_NUMBER') {
      return this.block(document, 'DUPLICATE_NUMBER');
    }
    const pending = await this.move(document, 'PENDING', {
      status_reason: 'NOT_AT_PROVIDER',
      next_attempt_at: new Date(),
    });
    if (pending) await this.send(pending);
  }

  /** Asks after a document the provider holds; asks it to try again when ZATCA was unavailable. */
  private async follow(document: ZatcaDocument): Promise<void> {
    const context = await this.contextFor(document);
    // Waits, so a document that cannot be asked about does not crowd the sweep.
    if (!context) return this.wait(document, document.status_reason);
    if (!document.wafeq_document_id) {
      const found = await this.lookup(context, document);
      if (found.kind === 'found') {
        return this.apply(document, found.outcome, found.response);
      }
      if (found.kind === 'conflict') {
        return this.block(document, 'DUPLICATE_NUMBER');
      }
      if (found.kind === 'absent' && this.quietOver(document)) {
        await this.move(document, 'PENDING', {
          status_reason: 'NOT_AT_PROVIDER',
          next_attempt_at: new Date(),
        });
        return;
      }
      return this.wait(document, document.status_reason);
    }
    const current = await this.client.getDocument(
      context,
      kindOf(document),
      document.wafeq_document_id,
    );
    if (!current.ok || !current.data) {
      return this.wait(document, document.status_reason);
    }
    const outcome = classifyStatus(current.data.status);
    if (outcome.kind === 'UNKNOWN') {
      return this.wait(document, outcome.reason);
    }
    if (outcome.kind === 'ERROR' && document.status === 'ERROR') {
      const retried = await this.client.retryDocument(
        context,
        kindOf(document),
        document.wafeq_document_id,
      );
      if (retried.ok || retried.status === 424) {
        return this.apply(document, classifyReport(retried), retried);
      }
      return this.wait(document, 'RETRY_REFUSED');
    }
    await this.apply(document, outcome, current);
  }

  /** Searches by our reference, then by number; a hit counts only if it is provably ours. */
  private async lookup(
    context: WafeqAccountContext,
    document: ZatcaDocument,
  ): Promise<Lookup> {
    const kind = kindOf(document);
    let candidates = await this.search(
      context,
      kind,
      `reference:${document.id}`,
    );
    if (!candidates) return { kind: 'unavailable' };
    let byNumber = false;
    if (candidates.length === 0) {
      const numbered = await this.search(
        context,
        kind,
        `document.id:${document.document_number}`,
      );
      if (!numbered) return { kind: 'unavailable' };
      // Only the exact number counts: if the provider ever ignored or loosened the keyword filter,
      // somebody else's document must not be read as a conflict (or as ours).
      candidates = numbered.filter(
        (c) =>
          c.status !== 'FAILED' &&
          c.document?.document_number === document.document_number,
      );
      byNumber = true;
    }
    for (const candidate of [...candidates].sort(precedence)) {
      const response = await this.client.getDocument(
        context,
        kind,
        candidate.document.id,
      );
      if (!response.ok || !response.data) return { kind: 'unavailable' };
      const ours =
        response.data.reference === document.id ||
        response.data.metadata?.zt_doc === document.id;
      if (!ours) {
        if (byNumber) return { kind: 'conflict' };
        continue;
      }
      const outcome = classifyStatus(response.data.status);
      // A refusal of an EARLIER attempt says nothing about the latest one.
      if (
        outcome.kind === 'FAILED' &&
        response.data.metadata?.zt_attempt !== String(document.attempt_count)
      ) {
        continue;
      }
      return { kind: 'found', outcome, response };
    }
    return { kind: 'absent' };
  }

  private async search(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    keyword: string,
  ): Promise<WafeqDocumentSummary[] | undefined> {
    const response = await this.client.listDocuments(context, kind, {
      keyword,
      pageSize: 50,
    });
    return response.ok && Array.isArray(response.data?.results)
      ? response.data.results
      : undefined;
  }

  /** The headers a filed document was sent with, even if its device was revoked since. */
  private async contextFor(
    document: ZatcaDocument,
  ): Promise<WafeqAccountContext | undefined> {
    try {
      this.config.apiKeyFor(document.environment);
    } catch {
      return undefined;
    }
    const device = document.device_id
      ? await this.dataSource.getRepository(ZatcaDevice).findOne({
          where: { id: document.device_id, tenantId: document.tenantId },
        })
      : null;
    if (!device) return undefined;
    const account = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOne({
        where: {
          id: device.connected_account_id,
          tenantId: document.tenantId,
          environment: document.environment,
        },
      });
    return account?.wafeq_account_id ? contextOf(account, device) : undefined;
  }

  // ── Recording ─────────────────────────────────────────────────────────────

  private async apply(
    document: ZatcaDocument,
    outcome: ReportOutcome,
    response: WafeqResponse<WafeqDocumentDetail>,
  ): Promise<void> {
    const facts = providerFacts(response);
    const settled = { ...facts, lease_expires_at: null };
    const http = { httpStatus: response.status || null };
    const retry = document.retry_count;
    try {
      switch (outcome.kind) {
        case 'REPORTED':
          await this.dataSource.transaction(async (manager) => {
            const done = await this.move(
              document,
              'REPORTED',
              { ...settled, status_reason: null, next_attempt_at: null },
              { manager, ...http },
            );
            if (done) {
              await enqueueZatcaArtifacts(manager, done.tenantId, done.id);
            }
          });
          return;
        case 'SUBMITTED':
          await this.move(
            document,
            'SUBMITTED',
            {
              ...settled,
              status_reason: null,
              next_attempt_at: after(POLL_MS),
            },
            http,
          );
          return;
        case 'ERROR':
          await this.move(
            document,
            'ERROR',
            {
              ...settled,
              status_reason: 'ZATCA_UNAVAILABLE',
              next_attempt_at: after(backoff(retry, 5)),
            },
            http,
          );
          return;
        case 'FAILED':
        case 'REJECTED':
        case 'BLOCKED':
          await this.move(
            document,
            outcome.kind,
            {
              ...settled,
              status_reason: outcome.reason,
              next_attempt_at: null,
            },
            http,
          );
          return;
        case 'BACKOFF':
          await this.move(
            document,
            'PENDING',
            {
              lease_expires_at: null,
              status_reason: outcome.reason,
              next_attempt_at: after((outcome.retryAfterSeconds ?? 60) * 1000),
            },
            http,
          );
          return;
        case 'DUPLICATE':
        case 'UNKNOWN':
          await this.move(
            document,
            'UNKNOWN',
            {
              ...settled,
              status_reason:
                outcome.kind === 'DUPLICATE'
                  ? 'DUPLICATE_NUMBER'
                  : outcome.reason,
              next_attempt_at: new Date(
                (document.attempt_started_at?.getTime() ?? Date.now()) +
                  this.quietMs,
              ),
            },
            http,
          );
          return;
      }
    } catch (err) {
      // The provider id it answered with already belongs to another of our documents.
      if (!isUniqueViolation(err)) throw err;
      await this.block(document, 'DUPLICATE_NUMBER');
    }
  }

  private async block(document: ZatcaDocument, reason: string): Promise<void> {
    await this.move(document, 'BLOCKED', {
      status_reason: reason,
      lease_expires_at: null,
      next_attempt_at: null,
    });
  }

  /** Keeps the state and looks again later, backing off. */
  private async wait(
    document: ZatcaDocument,
    reason: string | null,
    delayMs = backoff(document.retry_count, 1),
  ): Promise<void> {
    await this.move(document, document.status, {
      status_reason: reason,
      next_attempt_at: after(delayMs),
    });
  }

  /**
   * The one writer of a document's state: applied only if nobody moved it since it was read.
   * An event is recorded when the status or its reason changes.
   */
  private async move(
    document: ZatcaDocument,
    to: ZatcaDocumentStatus,
    patch: Partial<ZatcaDocument>,
    options: {
      manager?: EntityManager;
      httpStatus?: number | null;
      requestSha256?: string;
    } = {},
  ): Promise<ZatcaDocument | undefined> {
    const run = async (manager: EntityManager) => {
      const values: Partial<ZatcaDocument> = {
        ...patch,
        status: to,
        retry_count: to === document.status ? document.retry_count + 1 : 0,
      };
      const updated = await manager.getRepository(ZatcaDocument).update(
        {
          id: document.id,
          tenantId: document.tenantId,
          status: document.status,
          attempt_count: document.attempt_count,
        },
        values as never,
      );
      if (!updated.affected) return undefined;
      const reason =
        patch.status_reason === undefined
          ? document.status_reason
          : patch.status_reason;
      if (to !== document.status || reason !== document.status_reason) {
        await recordDocumentEvent(manager, {
          tenantId: document.tenantId,
          documentId: document.id,
          from: document.status,
          to,
          reason,
          httpStatus: options.httpStatus,
          attemptNo: values.attempt_count ?? document.attempt_count,
          requestSha256: options.requestSha256,
        });
      }
      const moved = Object.assign(new ZatcaDocument(), document, values);
      if (
        hasPrintableQr(moved) &&
        (!hasPrintableQr(document) ||
          moved.qr_code_data !== document.qr_code_data)
      ) {
        await requestRenders(manager, moved);
      }
      if (to !== document.status && moved.source_type === 'INVOICE') {
        await settleDependents(manager, moved);
      }
      return moved;
    };
    return options.manager
      ? run(options.manager)
      : this.dataSource.transaction(run);
  }

  private find(tenantId: string, id: string): Promise<ZatcaDocument | null> {
    return this.dataSource
      .getRepository(ZatcaDocument)
      .findOne({ where: { id, tenantId } });
  }

  private version(document: ZatcaDocument): Promise<TenantTaxProfileVersion> {
    return this.dataSource
      .getRepository(TenantTaxProfileVersion)
      .findOneByOrFail({
        id: document.profile_version_id,
        tenantId: document.tenantId,
      });
  }

  private quietOver(document: ZatcaDocument): boolean {
    const started = document.attempt_started_at ?? document.updated_at;
    return Date.now() - started.getTime() >= this.quietMs;
  }
}

function isCreditNote(document: ZatcaDocument): boolean {
  return document.document_type === 'SIMPLIFIED_CREDIT_NOTE';
}

function contextOf(
  account: ZatcaConnectedAccount,
  device: ZatcaDevice,
): WafeqAccountContext {
  return {
    environment: device.environment,
    connectedAccountId: account.wafeq_account_id!,
    branch: device.branch_label ?? undefined,
  };
}

/** What the provider said about the stored document; nothing is erased by a silent answer. */
function providerFacts(
  response: WafeqResponse<WafeqDocumentDetail>,
): Partial<ZatcaDocument> {
  const validation = sanitizeValidation(response);
  const facts: Partial<ZatcaDocument> = {
    validation,
    warning_count: validation?.warnings.length ?? 0,
  };
  const data = response.data;
  if (!data?.document?.id) return facts;
  facts.wafeq_document_id = data.document.id;
  facts.wafeq_status = data.status;
  if (data.qr_code_data) facts.qr_code_data = data.qr_code_data;
  if (data.document.issue_datetime) {
    facts.zatca_issue_datetime = new Date(data.document.issue_datetime);
  }
  if (data.sent_ts) facts.sent_ts = new Date(data.sent_ts);
  if (data.reported_ts) facts.reported_ts = new Date(data.reported_ts);
  return facts;
}

const PRECEDENCE: Record<string, number> = { REPORTED: 0, FAILED: 2 };

function precedence(a: WafeqDocumentSummary, b: WafeqDocumentSummary): number {
  return (PRECEDENCE[a.status] ?? 1) - (PRECEDENCE[b.status] ?? 1);
}

function halalas(value: unknown): number | undefined {
  const n = Number(value);
  return value === null ||
    value === undefined ||
    value === '' ||
    !Number.isFinite(n)
    ? undefined
    : Math.round(n * 100);
}

function after(ms: number): Date {
  return new Date(Date.now() + ms);
}

function backoff(retry: number, firstMinutes: number): number {
  return Math.min(
    MAX_BACKOFF_MS,
    firstMinutes * 60_000 * 2 ** Math.min(retry, 10),
  );
}
