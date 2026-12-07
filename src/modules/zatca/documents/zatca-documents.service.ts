import { Injectable } from '@nestjs/common';
import { DataSource, FindOptionsWhere, In } from 'typeorm';

import type { BranchScope } from '../../../core/branch-scope/branch-scope.service';
import { ErrorCode } from '../../../common/errors';
import { TenantTaxProfile } from '../../../entities/Payments/TenantTaxProfile';
import {
  ATTENTION_DOCUMENT_STATUSES,
  RESUBMITTABLE_DOCUMENT_STATUSES,
  SETTLED_DOCUMENT_STATUSES,
  ZatcaDocument,
  type ZatcaDocumentStatus,
  type ZatcaDocumentType,
  type ZatcaValidationMessage,
} from '../../../entities/Zatca/ZatcaDocument';
import { ZatcaDocumentEvent } from '../../../entities/Zatca/ZatcaDocumentEvent';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { StorageService } from '../../storage/storage.service';
import { refuse } from '../onboarding/zatca-refusal';
import { ZatcaConfig } from '../zatca.config';
import {
  enqueueZatcaSubmit,
  recordDocumentEvent,
} from './zatca-document.hooks';

export const ZATCA_DOCUMENT_AUDIT_ACTIONS = {
  resubmitted: 'zatca.document.resubmitted',
  xmlDownloaded: 'zatca.document.xml_downloaded',
} as const;

/** A signed-XML link lives only as long as a person needs to click it. */
const XML_URL_TTL_SECONDS = 120;

/** What the clinic sees of a document: never a provider id, a payload or the XML location. */
export interface ZatcaDocumentView {
  id: string;
  environment: 'simulation' | 'production';
  documentType: ZatcaDocumentType;
  documentNumber: string;
  referenceDocumentNumber: string | null;
  invoiceId: string;
  branchId: string | null;
  status: ZatcaDocumentStatus;
  reason: string | null;
  total: number;
  errors: ZatcaValidationMessage[];
  warnings: ZatcaValidationMessage[];
  createdAt: Date;
  reportedAt: Date | null;
  canResubmit: boolean;
}

export interface ZatcaDocumentSummary {
  counts: Partial<Record<ZatcaDocumentStatus, number>>;
  attention: number;
  awaitingDevice: number;
  /** Not reported after `alertHours`; ZATCA allows 24. */
  overdue: number;
  alertHours: number;
}

export interface ZatcaDocumentEventView {
  from: ZatcaDocumentStatus | null;
  to: ZatcaDocumentStatus;
  reason: string | null;
  actor: 'user' | 'system';
  at: Date;
}

function resubmittable(document: ZatcaDocument): boolean {
  return RESUBMITTABLE_DOCUMENT_STATUSES.includes(document.status);
}

function toView(d: ZatcaDocument): ZatcaDocumentView {
  return {
    id: d.id,
    environment: d.environment,
    documentType: d.document_type,
    documentNumber: d.document_number,
    referenceDocumentNumber: d.reference_document_number,
    invoiceId: d.invoice_id,
    branchId: d.branch_id,
    status: d.status,
    reason: d.status_reason,
    total: d.gross_minor / 100,
    errors: d.validation?.errors ?? [],
    warnings: d.validation?.warnings ?? [],
    createdAt: d.created_at,
    reportedAt: d.reported_ts,
    canResubmit: resubmittable(d),
  };
}

@Injectable()
export class ZatcaDocumentsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
    private readonly config: ZatcaConfig,
    private readonly storage: StorageService,
  ) {}

  async list(
    tenantId: string,
    scope: BranchScope,
    query: {
      status?: ZatcaDocumentStatus;
      documentType?: ZatcaDocumentType;
      attention?: boolean;
      invoiceId?: string;
      page: number;
      limit: number;
    },
  ) {
    const where: FindOptionsWhere<ZatcaDocument> = {
      tenantId,
      ...(query.attention
        ? { status: In([...ATTENTION_DOCUMENT_STATUSES]) }
        : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.documentType ? { document_type: query.documentType } : {}),
      ...(query.invoiceId ? { invoice_id: query.invoiceId } : {}),
      ...(scope.branchIds ? { branch_id: In(scope.branchIds) } : {}),
    };
    const [rows, total] = await this.dataSource
      .getRepository(ZatcaDocument)
      .findAndCount({
        where,
        order: { created_at: 'DESC', id: 'DESC' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      });
    return {
      items: rows.map(toView),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /** How the caller's documents stand, and whether any is running late. */
  async summary(
    tenantId: string,
    scope: BranchScope,
  ): Promise<ZatcaDocumentSummary> {
    const base = this.dataSource
      .getRepository(ZatcaDocument)
      .createQueryBuilder('d')
      .where('d.tenantId = :tenantId', { tenantId });
    if (scope.branchIds) {
      base.andWhere('d.branch_id = ANY(:branchIds::uuid[])', {
        branchIds: scope.branchIds,
      });
    }
    const rows: Array<{ status: ZatcaDocumentStatus; count: string }> =
      await base
        .clone()
        .select('d.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .groupBy('d.status')
        .getRawMany();
    const alertHours = this.config.reportingAlertHours;
    const overdue = await base
      .clone()
      .andWhere('d.status NOT IN (:...settled)', {
        settled: [...SETTLED_DOCUMENT_STATUSES],
      })
      .andWhere('d.created_at < :limit', {
        limit: new Date(Date.now() - alertHours * 3_600_000),
      })
      .getCount();
    const counts: ZatcaDocumentSummary['counts'] = {};
    for (const row of rows) counts[row.status] = Number(row.count);
    const sum = (statuses: readonly ZatcaDocumentStatus[]) =>
      statuses.reduce((total, status) => total + (counts[status] ?? 0), 0);
    return {
      counts,
      attention: sum(ATTENTION_DOCUMENT_STATUSES),
      awaitingDevice: counts.AWAITING_DEVICE ?? 0,
      overdue,
      alertHours,
    };
  }

  async get(tenantId: string, scope: BranchScope, id: string) {
    const document = await this.find(tenantId, scope, id);
    const events = await this.dataSource
      .getRepository(ZatcaDocumentEvent)
      .find({
        where: { tenantId, document_id: id },
        order: { created_at: 'ASC' },
        take: 200,
      });
    return {
      ...toView(document),
      /** From the signed XML; null until it is archived. */
      identifiers: document.xml_uuid
        ? {
            uuid: document.xml_uuid,
            counter: document.xml_counter,
            invoiceHash: document.xml_invoice_hash,
            previousHash: document.xml_previous_hash,
          }
        : null,
      /** The archived signed XML can be downloaded (`GET …/:id/xml`). */
      xmlArchived: !!document.xml_storage_key,
      xmlSha256: document.xml_sha256,
      /**
       * The provider's base64 TLV for the QR, shown once ZATCA has accepted the document. It is the
       * same string printed on the invoice, so it is no more private than the invoice itself.
       */
      qrCodeData: document.status === 'REPORTED' ? document.qr_code_data : null,
      issuedAt: document.zatca_issue_datetime,
      sentAt: document.sent_ts,
      attempts: document.attempt_count,
      history: events.map(
        (e): ZatcaDocumentEventView => ({
          from: e.from_status,
          to: e.to_status,
          reason: e.reason,
          actor: e.actor,
          at: e.created_at,
        }),
      ),
    };
  }

  /**
   * Sends a stopped document again, rebuilt from the invoice's frozen figures and the CURRENT tax
   * profile (that is what the owner can correct). The number stays; a refused document does not
   * hold it. A repeated click finds the document no longer stopped.
   */
  async resubmit(
    tenantId: string,
    scope: BranchScope,
    actorUserId: string,
    id: string,
  ) {
    const document = await this.find(tenantId, scope, id);
    if (!resubmittable(document)) throw this.wrongState();
    const profile = await this.dataSource
      .getRepository(TenantTaxProfile)
      .findOne({ where: { tenantId } });
    await this.dataSource.transaction(async (manager) => {
      const updated = await manager.getRepository(ZatcaDocument).update(
        {
          id,
          tenantId,
          status: document.status,
          resubmit_count: document.resubmit_count,
        },
        {
          status: 'PENDING',
          status_reason: null,
          validation: null,
          warning_count: 0,
          wafeq_document_id: null,
          wafeq_status: null,
          qr_code_data: null,
          document_key: null,
          zatca_issue_datetime: null,
          sent_ts: null,
          reported_ts: null,
          payload_enc: null,
          payload_sha256: null,
          profile_version_id:
            profile?.current_version_id ?? document.profile_version_id,
          retry_count: 0,
          resubmit_count: document.resubmit_count + 1,
          next_attempt_at: new Date(),
        } as never,
      );
      if (!updated.affected) throw this.wrongState();
      await recordDocumentEvent(manager, {
        tenantId,
        documentId: id,
        from: document.status,
        to: 'PENDING',
        reason: 'RESUBMITTED',
        attemptNo: document.attempt_count,
        actorUserId,
      });
      await enqueueZatcaSubmit(
        manager,
        tenantId,
        id,
        `resubmit-${document.resubmit_count + 1}`,
      );
    });
    await this.activity.record({
      tenantId,
      actorUserId,
      branchId: document.branch_id ?? undefined,
      action: ZATCA_DOCUMENT_AUDIT_ACTIONS.resubmitted,
      entityType: 'zatca_document',
      entityId: id,
      before: { status: document.status },
      after: { status: 'PENDING' },
    });
    return this.get(tenantId, scope, id);
  }

  /**
   * A short-lived link to the archived signed XML — the legal electronic document. Only for a
   * document of the caller's clinic and branch scope; every download is written to the activity
   * log. 404 until the worker has archived it.
   */
  async xmlDownload(
    tenantId: string,
    scope: BranchScope,
    actorUserId: string,
    id: string,
  ): Promise<{ url: string; fileName: string; sha256: string | null }> {
    const document = await this.find(tenantId, scope, id);
    if (!document.xml_storage_key) {
      throw refuse(
        'ZATCA_XML_NOT_ARCHIVED',
        'The signed XML has not been archived yet',
        ErrorCode.NOT_FOUND,
      );
    }
    const url = await this.storage.getSignedDownloadUrl(
      document.xml_storage_key,
      tenantId,
      XML_URL_TTL_SECONDS,
    );
    await this.activity.record({
      tenantId,
      actorUserId,
      branchId: document.branch_id ?? undefined,
      action: ZATCA_DOCUMENT_AUDIT_ACTIONS.xmlDownloaded,
      entityType: 'zatca_document',
      entityId: id,
    });
    return {
      url,
      fileName: `${document.document_number.replace(/[^A-Za-z0-9_-]/g, '_')}.xml`,
      sha256: document.xml_sha256,
    };
  }

  /** Another clinic's document, or one of a branch out of scope, is simply not found. */
  private async find(
    tenantId: string,
    scope: BranchScope,
    id: string,
  ): Promise<ZatcaDocument> {
    const document = await this.dataSource
      .getRepository(ZatcaDocument)
      .findOne({ where: { id, tenantId } });
    if (
      !document ||
      (scope.branchIds && !scope.branchIds.includes(document.branch_id ?? ''))
    ) {
      throw refuse(
        'DOCUMENT_NOT_FOUND',
        'Document not found',
        ErrorCode.NOT_FOUND,
      );
    }
    return document;
  }

  private wrongState() {
    return refuse(
      'ZATCA_DOCUMENT_STATE',
      'This document is not in a state that allows that',
      ErrorCode.CONFLICT,
    );
  }
}
