import type { EntityManager } from 'typeorm';

import {
  ZatcaDocument,
  type ZatcaDocumentStatus,
} from '../../../entities/Zatca/ZatcaDocument';

/** What an invoice screen says about the e-invoice. Provider ids and payloads never leave. */
export interface InvoiceZatcaSummary {
  documentId: string;
  status: ZatcaDocumentStatus;
  reason: string | null;
  reportedAt: Date | null;
  hasWarnings: boolean;
}

export async function loadInvoiceZatcaSummary(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<InvoiceZatcaSummary | null> {
  const document = await manager.getRepository(ZatcaDocument).findOne({
    where: { tenantId, invoice_id: invoiceId, source_type: 'INVOICE' },
    order: { created_at: 'DESC' },
  });
  return document
    ? {
        documentId: document.id,
        status: document.status,
        reason: document.status_reason,
        reportedAt: document.reported_ts,
        hasWarnings: document.warning_count > 0,
      }
    : null;
}
