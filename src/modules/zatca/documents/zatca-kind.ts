import type { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import type { WafeqDocumentKind } from '../wafeq/wafeq-zatca.types';

/** The provider keeps invoices and credit notes apart. */
export function kindOf(document: ZatcaDocument): WafeqDocumentKind {
  return document.document_type === 'SIMPLIFIED_CREDIT_NOTE'
    ? 'simplified-credit-notes'
    : 'simplified-invoices';
}
