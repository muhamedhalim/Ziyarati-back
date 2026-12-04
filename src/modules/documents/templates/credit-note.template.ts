import { DocumentBlock, DocumentTemplate } from '../document-blocks';
import {
  taxDocumentBlocks,
  type InvoiceDocumentData,
  type InvoiceDocumentTax,
} from './invoice.template';

/**
 * A simplified credit note (spec 021): the tax document layout, naming the invoice it credits.
 * Its figures are the CREDITED ones. Nothing produces its data yet — credit notes are phase 7.
 */
export interface CreditNoteDocumentData extends InvoiceDocumentData {
  tax: InvoiceDocumentTax;
  /** `invoiceNumber` is the note's own number; this is the invoice it credits. */
  originalInvoiceNumber: string;
  reason: string;
}

export class CreditNoteTemplate implements DocumentTemplate {
  toBlocks(rawData: unknown): DocumentBlock[] {
    const data = rawData as CreditNoteDocumentData;
    return taxDocumentBlocks(
      // A note takes money back: what was paid or is due belongs to the invoice.
      { ...data, visit: null },
      data.tax,
      {
        title: {
          ar: 'إشعار دائن لفاتورة ضريبية مبسطة',
          en: 'Credit note for a simplified tax invoice',
        },
        number: { ar: 'رقم الإشعار الدائن', en: 'Credit note number' },
        extra: [
          {
            ar: 'الفاتورة الأصلية',
            en: 'Original invoice',
            value: data.originalInvoiceNumber,
          },
          { ar: 'سبب الإصدار', en: 'Reason', value: data.reason },
        ],
      },
    );
  }
}
