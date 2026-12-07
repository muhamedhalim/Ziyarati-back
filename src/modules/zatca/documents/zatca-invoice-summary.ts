import type { EntityManager } from 'typeorm';

import {
  ZatcaDocument,
  type ZatcaDocumentStatus,
  type ZatcaDocumentType,
} from '../../../entities/Zatca/ZatcaDocument';

/** What an invoice screen says about the e-invoice. Provider ids and payloads never leave. */
export interface InvoiceZatcaSummary {
  documentId: string;
  status: ZatcaDocumentStatus;
  reason: string | null;
  reportedAt: Date | null;
  hasWarnings: boolean;
  documentType: ZatcaDocumentType;
  environment: 'simulation' | 'production';
  /**
   * ZATCA's QR (base64 TLV) once a provider answer confirmed the report: the string printed on the
   * invoice itself, so whoever may see the invoice may see it.
   */
  qrCodeData: string | null;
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
        documentType: document.document_type,
        environment: document.environment,
        qrCodeData:
          document.status === 'REPORTED' ? document.qr_code_data : null,
      }
    : null;
}
