import { DocumentBlock, DocumentTemplate } from '../document-blocks';
import {
  InvoiceDocumentData,
  InvoiceDocumentTax,
  InvoiceTemplate,
  money,
  taxDocumentParts,
} from './invoice.template';

/** Numbers only: the currency is stated once, and the paper is 80 mm wide. */
const COLUMNS = [
  { en: 'Item', ar: 'البند', width: 0.3 },
  { en: 'Qty', ar: 'الكمية', width: 0.13 },
  { en: 'Unit excl. VAT', ar: 'سعر الوحدة', width: 0.19 },
  { en: 'VAT', ar: 'الضريبة', width: 0.17 },
  { en: 'Total', ar: 'الإجمالي', width: 0.21 },
];

/**
 * The thermal-printer copy of an invoice (spec 021, phase 10): the same stored figures, frozen
 * identity and QR as the A4 document, laid out for an 80 mm roll.
 */
export class ReceiptTemplate implements DocumentTemplate {
  readonly page = 'receipt';

  toBlocks(rawData: unknown, locale: 'ar' | 'en'): DocumentBlock[] {
    const data = rawData as InvoiceDocumentData;
    return data.tax
      ? taxReceipt(data, data.tax)
      : plainReceipt(data, new InvoiceTemplate().toBlocks(data, locale));
  }
}

function taxReceipt(
  data: InvoiceDocumentData,
  tax: InvoiceDocumentTax,
): DocumentBlock[] {
  const parts = taxDocumentParts(data, tax, {
    title: { ar: 'فاتورة ضريبية مبسطة', en: 'Simplified tax invoice' },
    number: { ar: 'رقم الفاتورة', en: 'Invoice number' },
  });
  const number = (value: number) => value.toFixed(2);
  return [
    parts.title,
    { type: 'heading', text: data.clinic.name },
    { type: 'bilingualRows', rows: parts.seller },
    { type: 'spacer' },
    { type: 'bilingualRows', rows: parts.details },
    { type: 'spacer' },
    {
      type: 'bilingualTable',
      columns: COLUMNS,
      rows: data.items.map((item, i) => {
        const line = tax.lines[i];
        return [
          item.description,
          String(item.quantity),
          number(line.netAmount / item.quantity),
          `${number(line.taxAmount)} (${line.ratePercent}%)`,
          number(line.grossAmount),
        ];
      }),
    },
    { type: 'spacer' },
    { type: 'bilingualRows', rows: parts.totals },
    // Last on a receipt: it is what the customer tears off and scans.
    ...(parts.qr ? [{ type: 'spacer' as const }, parts.qr] : []),
  ];
}

/** Without VAT figures: the A4 document's own wording, with each line as text instead of a table. */
function plainReceipt(
  data: InvoiceDocumentData,
  blocks: DocumentBlock[],
): DocumentBlock[] {
  return blocks.flatMap((block): DocumentBlock[] =>
    block.type !== 'table'
      ? [block]
      : data.items.flatMap((item): DocumentBlock[] => [
          { type: 'text', text: item.description },
          {
            type: 'text',
            text: `${item.quantity} × ${money(item.unitPrice, data.currency)} = ${money(item.lineTotal, data.currency)}`,
          },
        ]),
  );
}
