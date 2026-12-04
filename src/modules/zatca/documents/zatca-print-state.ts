import type { EntityManager } from 'typeorm';

import {
  ZatcaDocument,
  type ZatcaDocumentStatus,
} from '../../../entities/Zatca/ZatcaDocument';

export interface ZatcaPrintState {
  status: ZatcaDocumentStatus;
  reason: string | null;
  /** May the invoice be handed to the customer now? */
  printable: boolean;
  qrCodeData: string | null;
  issuedAt: Date | null;
  /** The tax identity the document was filed with. */
  profileVersionId: string;
  /** Numbers of the credit notes ZATCA holds against it. */
  creditNotes: string[];
}

/** The statuses under which a QR returned by the provider belongs on the printed invoice. */
const QR_STATUSES: ZatcaDocumentStatus[] = ['REPORTED', 'SUBMITTED', 'ERROR'];

export function hasPrintableQr(document: {
  status: ZatcaDocumentStatus;
  qr_code_data?: string | null;
}): boolean {
  return QR_STATUSES.includes(document.status) && !!document.qr_code_data;
}

/**
 * An invoice owed to ZATCA is printed only with its QR code; one that needs none (zero total) or
 * was voided before filing prints as it is. Null when nothing is owed for the invoice.
 */
export async function loadInvoicePrintState(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<ZatcaPrintState | null> {
  const document = await manager.getRepository(ZatcaDocument).findOne({
    where: { tenantId, invoice_id: invoiceId, source_type: 'INVOICE' },
    // 'production' sorts before 'simulation': the legal one wins.
    order: { environment: 'ASC', created_at: 'DESC' },
  });
  if (!document) return null;
  const notes = await manager.getRepository(ZatcaDocument).find({
    where: { tenantId, depends_on_document_id: document.id },
    order: { created_at: 'ASC' },
  });
  return {
    profileVersionId: document.profile_version_id,
    creditNotes: notes.filter(hasPrintableQr).map((n) => n.document_number),
    status: document.status,
    reason: document.status_reason,
    printable:
      document.status === 'NOT_REQUIRED' ||
      document.status === 'CANCELLED' ||
      hasPrintableQr(document),
    qrCodeData: hasPrintableQr(document) ? document.qr_code_data : null,
    issuedAt: document.zatca_issue_datetime,
  };
}

/** Only these can have an obligation, so only these are worth looking up. */
export function mayBeOwedToZatca(invoice: {
  tax_profile_version_id?: string | null;
  currency: string;
}): boolean {
  return !!invoice.tax_profile_version_id || invoice.currency !== 'SAR';
}
