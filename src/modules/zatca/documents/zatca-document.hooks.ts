import { EntityManager, In, Not } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { toCents } from '../../../common/utils/money.util';
import { OutboxJob } from '../../../entities/Campaigns/OutboxJob';
import {
  FILED_DOCUMENT_STATUSES,
  ZatcaDocument,
  type ZatcaDocumentStatus,
} from '../../../entities/Zatca/ZatcaDocument';
import { ZatcaDocumentEvent } from '../../../entities/Zatca/ZatcaDocumentEvent';
import { JOB, QUEUE } from '../../../queue/queue.constants';
import { CAPTURED_PAYMENT_STATUSES_SQL } from '../../payments/payment-status-sql';

/**
 * What the invoice paths tell e-invoicing (spec 021). Plain functions on the CALLER'S transaction
 * manager: they write an obligation and an outbox row, and nothing else. No provider is contacted
 * and no document is built here, so only a database error can fail the business transaction.
 *
 * A document is owed when the clinic's stage points at an environment whose reporting had started
 * (its first device was active) when the invoice was issued.
 */

export const ZATCA_JOB_OPTS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;

/** The invoice's environment account, and the moment from which its invoices are owed. */
export const OWED_INVOICE_JOINS = `
  JOIN "tenant_tax_profiles" p
    ON p."tenantId" = i."tenantId" AND p."zatca_stage" <> 'OFF'
  JOIN "zatca_connected_accounts" a
    ON a."tenantId" = i."tenantId" AND a."environment" = lower(p."zatca_stage")
   AND a."status" <> 'ARCHIVED' AND a."reporting_started_at" <= i."issued_at"`;

/**
 * VAT figures were written for it, or they could not be only because it is not in riyals while the
 * clinic's VAT invoicing was on.
 */
export const OWED_INVOICE_FILTER = `
  i."status" NOT IN ('DRAFT', 'VOID') AND i."deleted_at" IS NULL
  AND (i."tax_profile_version_id" IS NOT NULL
       OR (i."currency" <> 'SAR' AND p."vat_invoicing_enabled" AND EXISTS (
             SELECT 1 FROM "tenant_tax_profile_versions" v
              WHERE v."id" = p."current_version_id" AND v."vat_registered"
                AND (i."issued_at" AT TIME ZONE 'Asia/Riyadh')::date >= v."vat_effective_from")))`;

interface Created {
  id: string;
  status: ZatcaDocumentStatus;
  environment: 'simulation' | 'production';
  status_reason: string | null;
}

/**
 * Records that an issued invoice must be reported. Idempotent. Call it AFTER the invoice's balance
 * was derived, so an insured invoice and the payments it adopted are already known.
 */
export async function recordInvoiceObligation(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<boolean> {
  const rows: Created[] = await manager.query(
    `INSERT INTO "zatca_documents"
       ("tenantId", "environment", "source_type", "source_id", "invoice_id", "branch_id",
        "document_type", "document_number", "profile_version_id",
        "taxable_minor", "tax_minor", "gross_minor", "status", "status_reason", "next_attempt_at")
     SELECT i."tenantId", a."environment", 'INVOICE', i."id", i."id", i."branchId",
            'SIMPLIFIED_INVOICE', i."invoice_number",
            COALESCE(i."tax_profile_version_id", p."current_version_id"),
            round(i."taxable_amount" * 100), round(i."tax_total_amount" * 100),
            round(i."total_amount" * 100),
            CASE WHEN i."total_amount" = 0 THEN 'NOT_REQUIRED'
                 WHEN i."currency" <> 'SAR' OR i."payment_status" = 'INSURANCE' THEN 'BLOCKED'
                 ELSE 'PENDING' END,
            CASE WHEN i."total_amount" = 0 THEN 'ZERO_TOTAL'
                 WHEN i."currency" <> 'SAR' THEN 'CURRENCY_NOT_SAR'
                 WHEN i."payment_status" = 'INSURANCE' THEN 'INSURANCE_HOLD' END,
            CASE WHEN i."total_amount" > 0 AND i."currency" = 'SAR'
                  AND i."payment_status" <> 'INSURANCE' THEN now() END
       FROM "invoices" i ${OWED_INVOICE_JOINS}
      WHERE i."id" = $2 AND i."tenantId" = $1 AND ${OWED_INVOICE_FILTER}
     ON CONFLICT DO NOTHING
     RETURNING "id", "status", "environment", "status_reason"`,
    [tenantId, invoiceId],
  );
  const created = rows[0];
  if (!created) return false;
  await recordDocumentEvent(manager, {
    tenantId,
    documentId: created.id,
    from: null,
    to: created.status,
    reason: created.status_reason,
  });
  if (created.status === 'PENDING') {
    await enqueueZatcaSubmit(manager, tenantId, created.id, 'new');
  }
  if (created.status !== 'NOT_REQUIRED') {
    // A booking payment can be refunded before the visit's invoice exists, so no refund path
    // could have raised its credit note.
    const refunds: Array<{ id: string }> = await manager.query(
      `SELECT r."id" FROM "refunds" r
         JOIN "payments" p ON p."id" = r."paymentId"
        WHERE r."tenantId" = $1 AND p."invoiceId" = $2 AND r."status" = 'SUCCEEDED'
          AND r."invoice_effect" IS DISTINCT FROM 'RETURN'
        ORDER BY r."completed_at", r."id"`,
      [tenantId, invoiceId],
    );
    for (const refund of refunds) {
      await recordRefundZatcaEffect(manager, tenantId, refund.id);
    }
  }
  return true;
}

/**
 * A completed refund that gave back part of a sale owes ZATCA a credit note. Call it, inside the
 * refund's transaction, from EVERY path that completes a refund. Idempotent.
 *
 * A `RETURN` refund (money handed back while the amount stays owed) takes back no sale, and
 * neither does returning an overpayment.
 */
export async function recordRefundZatcaEffect(
  manager: EntityManager,
  tenantId: string,
  refundId: string,
): Promise<void> {
  const rows: Array<{
    invoice_id: string;
    amount: string;
    total: string;
    paid: string;
    earlier: string;
  }> = await manager.query(
    `SELECT i."id" AS invoice_id, r."amount", i."total_amount" AS total,
            COALESCE((SELECT SUM(x."amount") FROM "payments" x
                       WHERE x."tenantId" = $1 AND x."invoiceId" = i."id"
                         AND x."deleted_at" IS NULL
                         AND x."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})), 0) AS paid,
            COALESCE((SELECT SUM(o."amount") FROM "refunds" o
                        JOIN "payments" q ON q."id" = o."paymentId"
                       WHERE o."tenantId" = $1 AND q."invoiceId" = i."id"
                         AND o."status" = 'SUCCEEDED'
                         AND (o."completed_at", o."id") < (r."completed_at", r."id")), 0) AS earlier
       FROM "refunds" r
       JOIN "payments" p ON p."id" = r."paymentId"
       JOIN "invoices" i ON i."id" = p."invoiceId" AND i."tenantId" = r."tenantId"
      WHERE r."tenantId" = $1 AND r."id" = $2 AND r."status" = 'SUCCEEDED'
        AND r."invoice_effect" IS DISTINCT FROM 'RETURN'`,
    [tenantId, refundId],
  );
  const refund = rows?.[0];
  if (!refund) return;
  const originals = await invoiceDocuments(
    manager,
    tenantId,
    refund.invoice_id,
  );
  const overpaid = Math.max(0, toCents(refund.paid) - toCents(refund.total));
  const overpaidLeft = Math.max(0, overpaid - toCents(refund.earlier));
  const creditable = Math.max(0, toCents(refund.amount) - overpaidLeft);
  for (const original of originals) {
    await createCreditNote(manager, original, {
      sourceType: 'REFUND',
      sourceId: refundId,
      grossMinor: creditable,
    });
  }
}

/** The documents of an invoice that stand (or will stand) at ZATCA. */
function invoiceDocuments(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<ZatcaDocument[]> {
  return manager.getRepository(ZatcaDocument).find({
    where: {
      tenantId,
      invoice_id: invoiceId,
      source_type: 'INVOICE',
      status: Not(In(['NOT_REQUIRED', 'CANCELLED'])),
    },
  });
}

/**
 * Records one credit note against an invoice's document. It is filed only once that invoice is
 * `REPORTED`; what it takes back line by line is worked out by the worker.
 */
async function createCreditNote(
  manager: EntityManager,
  original: ZatcaDocument,
  note: {
    sourceType: 'REFUND' | 'VOID';
    sourceId: string;
    grossMinor: number;
    actorUserId?: string | null;
  },
): Promise<void> {
  const { tenantId, environment } = original;
  const documents = manager.getRepository(ZatcaDocument);
  const source = {
    tenantId,
    environment,
    source_type: note.sourceType,
    source_id: note.sourceId,
  };
  // Looked up first so a repeat does not use up a number.
  if (await documents.existsBy(source)) return;
  const status: ZatcaDocumentStatus =
    note.grossMinor === 0
      ? 'NOT_REQUIRED'
      : original.status === 'REPORTED'
        ? 'PENDING'
        : 'WAITING_DEPENDENCY';
  const reason = status === 'NOT_REQUIRED' ? 'OVERPAYMENT_RETURNED' : null;
  const inserted = await manager
    .createQueryBuilder()
    .insert()
    .into(ZatcaDocument)
    .values({
      ...source,
      invoice_id: original.invoice_id,
      branch_id: original.branch_id,
      document_type: 'SIMPLIFIED_CREDIT_NOTE',
      document_number: await nextCreditNoteNumber(manager, tenantId),
      reference_document_number: original.document_number,
      depends_on_document_id: original.id,
      profile_version_id: original.profile_version_id,
      gross_minor: note.grossMinor,
      status,
      status_reason: reason,
      next_attempt_at: status === 'NOT_REQUIRED' ? null : new Date(),
    })
    .orIgnore()
    .returning('id')
    .execute();
  const id = (inserted.raw as Array<{ id: string }>)[0]?.id;
  if (!id) return;
  await recordDocumentEvent(manager, {
    tenantId,
    documentId: id,
    from: null,
    to: status,
    reason,
    actorUserId: note.actorUserId,
  });
  if (status !== 'NOT_REQUIRED') {
    await enqueueZatcaSubmit(manager, tenantId, id, 'new');
  }
}

async function nextCreditNoteNumber(
  manager: EntityManager,
  tenantId: string,
): Promise<string> {
  const rows: Array<{ seq: string; year: string }> = await manager.query(
    `INSERT INTO tenant_counters (tenant_id, name, seq)
     VALUES ($1, 'credit_note', 1)
     ON CONFLICT (tenant_id, name)
     DO UPDATE SET seq = tenant_counters.seq + 1
     RETURNING seq, to_char(now() AT TIME ZONE 'Asia/Riyadh', 'YYYY') AS year`,
    [tenantId],
  );
  return `CN-${rows[0].year}-${String(rows[0].seq).padStart(6, '0')}`;
}

/**
 * Voiding an invoice drops its document if it was never filed. One that was (or may have been)
 * filed is reversed by a credit note for the whole invoice instead.
 *
 * The caller holds the invoice row lock. The worker takes a share of that same lock before it
 * starts a report, so a document cannot be filed between this check and the void.
 */
export async function cancelDocumentsForVoid(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
  actorUserId: string | null,
): Promise<void> {
  for (const document of await invoiceDocuments(manager, tenantId, invoiceId)) {
    if (FILED_DOCUMENT_STATUSES.includes(document.status)) {
      await createCreditNote(manager, document, {
        sourceType: 'VOID',
        sourceId: invoiceId,
        grossMinor: document.gross_minor,
        actorUserId,
      });
      continue;
    }
    const updated = await manager.getRepository(ZatcaDocument).update(
      { id: document.id, tenantId, status: document.status },
      {
        status: 'CANCELLED',
        status_reason: 'INVOICE_VOIDED',
        next_attempt_at: null,
      },
    );
    if (!updated.affected) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The e-invoice of this invoice just changed. Try again',
        publicContext: { reason: 'ZATCA_DOCUMENT_BUSY' },
      });
    }
    await recordDocumentEvent(manager, {
      tenantId,
      documentId: document.id,
      from: document.status,
      to: 'CANCELLED',
      reason: 'INVOICE_VOIDED',
      attemptNo: document.attempt_count,
      actorUserId,
    });
  }
}

export async function recordDocumentEvent(
  manager: EntityManager,
  event: {
    tenantId: string;
    documentId: string;
    from: ZatcaDocumentStatus | null;
    to: ZatcaDocumentStatus;
    reason?: string | null;
    httpStatus?: number | null;
    attemptNo?: number;
    requestSha256?: string | null;
    actorUserId?: string | null;
  },
): Promise<void> {
  await manager.getRepository(ZatcaDocumentEvent).insert({
    tenantId: event.tenantId,
    document_id: event.documentId,
    from_status: event.from,
    to_status: event.to,
    actor: event.actorUserId ? 'user' : 'system',
    actor_user_id: event.actorUserId ?? null,
    reason: event.reason ?? null,
    http_status: event.httpStatus ?? null,
    attempt_no: event.attemptNo ?? 0,
    request_sha256: event.requestSha256 ?? null,
  });
}

/** `occasion` tells one request to submit apart from the next, so the queue does not drop it. */
export function enqueueZatcaSubmit(
  manager: EntityManager,
  tenantId: string,
  documentId: string,
  occasion: string,
): Promise<void> {
  return enqueue(manager, JOB.ZATCA_SUBMIT, tenantId, documentId, occasion);
}

export function enqueueZatcaArtifacts(
  manager: EntityManager,
  tenantId: string,
  documentId: string,
): Promise<void> {
  return enqueue(manager, JOB.ZATCA_ARTIFACTS, tenantId, documentId, 'xml');
}

async function enqueue(
  manager: EntityManager,
  jobName: string,
  tenantId: string,
  documentId: string,
  occasion: string,
): Promise<void> {
  await manager
    .createQueryBuilder()
    .insert()
    .into(OutboxJob)
    .values({
      queue: QUEUE.ZATCA,
      job_name: jobName,
      // Hyphens only: BullMQ rejects ':' in a custom job id.
      dedupe_key: `${jobName.replace('.', '-')}-${documentId}-${occasion}`,
      payload: { tenantId, documentId },
      opts: { ...ZATCA_JOB_OPTS },
    })
    .orIgnore()
    .execute();
}
