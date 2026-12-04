import { EXEMPTION_REASON_TEXT } from '../../payments/invoice-tax';
import { DocumentBlock, DocumentTemplate } from '../document-blocks';

/**
 * A VAT invoice prints a different, always bilingual layout (`taxDocumentBlocks`).
 *
 * Spec 014 (Clinic Platform Completion) — T094 (US12, FR-I002, FR-I006).
 *
 * Renders from data the caller already assembled and authorized — this
 * template performs no data access of its own (no repository, no tenant
 * context). Every field in FR-I002 is laid out. A tax line is produced ONLY
 * from VAT figures stored on the invoice (`data.tax`, spec 021); without them
 * there is none (FR-I006 — nothing may be invented). A DISCOUNT line
 * appears only on a visit invoice that actually carries one (a promotion that
 * was applied when it was booked), together with the paid / balance lines. Line items carry no currency of their own (see `InvoiceItem`),
 * so every amount here is, by construction, already in `data.currency` —
 * there is nothing to reconcile (FR-I005b).
 */
export interface InvoiceDocumentClinic {
  name: string;
  legalName?: string | null;
  registrationNumber?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
}

export interface InvoiceDocumentPatient {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface InvoiceDocumentItem {
  description: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

/** Visit-invoice extras (all optional: a hand-made invoice has none of them). */
export interface InvoiceDocumentVisit {
  branchName?: string | null;
  branchPhone?: string | null;
  doctorName?: string | null;
  subtotal?: number | null;
  discount?: number | null;
  paid?: number | null;
  balanceDue?: number | null;
  paymentStatus?: string | null;
  paymentMethods?: string[] | null;
}

export interface InvoiceDocumentTaxLine {
  netAmount: number;
  ratePercent: number;
  taxAmount: number;
  grossAmount: number;
  exemptionReason?: string | null;
}

/** The VAT figures stored on the invoice, and the identities frozen with them (spec 021). */
export interface InvoiceDocumentTax {
  sellerLegalNameAr: string | null;
  sellerLegalNameEn: string | null;
  vatNumber: string;
  crNumber: string | null;
  address: string;
  buyerName: string | null;
  buyerIdentityNumber: string | null;
  /** One per item, in the same order. */
  lines: InvoiceDocumentTaxLine[];
  categories: {
    ratePercent: number;
    taxableAmount: number;
    taxAmount: number;
  }[];
  taxableAmount: number;
  taxAmount: number;
  roundingAmount: number;
}

/** What e-invoicing says about printing this invoice; absent when nothing is owed to ZATCA. */
export interface InvoiceDocumentZatca {
  printable: boolean;
  qrCodeData: string | null;
  /** The issue time ZATCA holds, when the provider told us. */
  issuedAt: string | null;
  /** Credit notes ZATCA holds against this invoice. */
  creditNotes?: string[];
}

export interface InvoiceDocumentData {
  clinic: InvoiceDocumentClinic;
  tax?: InvoiceDocumentTax | null;
  zatca?: InvoiceDocumentZatca | null;
  visit?: InvoiceDocumentVisit | null;
  patient?: InvoiceDocumentPatient | null;
  invoiceNumber: string;
  issuedAt: string;
  currency: string;
  status: string;
  items: InvoiceDocumentItem[];
  total: number;
}

const LABELS = {
  en: {
    legalName: 'Legal name',
    registrationNumber: 'Registration number',
    contact: 'Contact',
    invoiceNumber: 'Invoice number',
    issueDate: 'Issue date',
    patient: 'Patient',
    status: 'Status',
    description: 'Description',
    quantity: 'Qty',
    unitPrice: 'Unit price',
    lineTotal: 'Line total',
    total: 'Total',
    currency: 'Currency',
    branch: 'Branch',
    doctor: 'Doctor',
    subtotal: 'Subtotal',
    discount: 'Discount',
    paid: 'Paid',
    balanceDue: 'Balance due',
    paymentStatus: 'Payment status',
    paymentMethod: 'Payment method',
  },
  ar: {
    legalName: 'الاسم القانوني',
    registrationNumber: 'رقم السجل التجاري',
    contact: 'التواصل',
    invoiceNumber: 'رقم الفاتورة',
    issueDate: 'تاريخ الإصدار',
    patient: 'المريض',
    status: 'الحالة',
    description: 'الوصف',
    quantity: 'الكمية',
    unitPrice: 'سعر الوحدة',
    lineTotal: 'إجمالي البند',
    total: 'الإجمالي',
    currency: 'العملة',
    branch: 'الفرع',
    doctor: 'الطبيب',
    subtotal: 'المجموع قبل الخصم',
    discount: 'الخصم',
    paid: 'المدفوع',
    balanceDue: 'المتبقي',
    paymentStatus: 'حالة الدفع',
    paymentMethod: 'طريقة الدفع',
  },
} as const;

export function money(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

function joinContact(email?: string | null, phone?: string | null): string {
  return [email, phone].filter(Boolean).join(' · ') || '—';
}

export class InvoiceTemplate implements DocumentTemplate {
  toBlocks(rawData: unknown, locale: 'ar' | 'en'): DocumentBlock[] {
    const data = rawData as InvoiceDocumentData;
    if (data.tax) {
      return taxDocumentBlocks(data, data.tax, {
        title: { ar: 'فاتورة ضريبية مبسطة', en: 'Simplified tax invoice' },
        number: { ar: 'رقم الفاتورة', en: 'Invoice number' },
      });
    }
    const t = LABELS[locale];

    const clinicRows: { label: string; value: string }[] = [];
    if (data.clinic.legalName) {
      clinicRows.push({ label: t.legalName, value: data.clinic.legalName });
    }
    if (data.clinic.registrationNumber) {
      clinicRows.push({
        label: t.registrationNumber,
        value: data.clinic.registrationNumber,
      });
    }
    clinicRows.push({
      label: t.contact,
      value: joinContact(data.clinic.contactEmail, data.clinic.contactPhone),
    });

    const invoiceRows: { label: string; value: string }[] = [
      { label: t.invoiceNumber, value: data.invoiceNumber },
      { label: t.issueDate, value: data.issuedAt },
      { label: t.status, value: data.status },
      { label: t.currency, value: data.currency },
    ];
    if (data.patient) {
      invoiceRows.splice(2, 0, {
        label: t.patient,
        value: patientLine(data.patient),
      });
    }

    const v = data.visit ?? null;
    if (v?.branchName) {
      invoiceRows.push({ label: t.branch, value: branchLine(v) });
    }
    if (v?.doctorName)
      invoiceRows.push({ label: t.doctor, value: v.doctorName });
    if (v?.paymentStatus) {
      invoiceRows.push({ label: t.paymentStatus, value: v.paymentStatus });
    }
    if (v?.paymentMethods?.length) {
      invoiceRows.push({
        label: t.paymentMethod,
        value: v.paymentMethods.join(', '),
      });
    }

    const totalRows: { label: string; value: string }[] = [];
    if (v && (v.discount ?? 0) > 0 && v.subtotal != null) {
      totalRows.push({
        label: t.subtotal,
        value: money(v.subtotal, data.currency),
      });
      totalRows.push({
        label: t.discount,
        value: `-${money(v.discount as number, data.currency)}`,
      });
    }
    totalRows.push({ label: t.total, value: money(data.total, data.currency) });
    if (v && v.paid != null) {
      totalRows.push({ label: t.paid, value: money(v.paid, data.currency) });
    }
    if (v && v.balanceDue != null) {
      totalRows.push({
        label: t.balanceDue,
        value: money(v.balanceDue, data.currency),
      });
    }

    return [
      { type: 'heading', text: data.clinic.name },
      { type: 'keyValue', rows: clinicRows },
      { type: 'spacer' },
      { type: 'keyValue', rows: invoiceRows },
      { type: 'spacer' },
      {
        type: 'table',
        headers: [t.description, t.quantity, t.unitPrice, t.lineTotal],
        rows: data.items.map((item) => [
          item.description,
          String(item.quantity),
          money(item.unitPrice, data.currency),
          money(item.lineTotal, data.currency),
        ]),
      },
      { type: 'spacer' },
      { type: 'keyValue', rows: totalRows },
    ];
  }
}

function patientLine(patient: InvoiceDocumentPatient): string {
  return [patient.name, joinContact(patient.email, patient.phone)]
    .filter(Boolean)
    .join(' — ');
}

function branchLine(visit: InvoiceDocumentVisit): string {
  return [visit.branchName, visit.branchPhone].filter(Boolean).join(' · ');
}

const RIYADH_DATE_TIME = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Riyadh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const TAX_COLUMNS = [
  { en: 'Description', ar: 'الوصف', width: 0.27 },
  { en: 'Qty', ar: 'الكمية', width: 0.07 },
  { en: 'Unit price excl. VAT', ar: 'سعر الوحدة', width: 0.14 },
  { en: 'Taxable amount', ar: 'المبلغ الخاضع', width: 0.14 },
  { en: 'VAT %', ar: 'النسبة', width: 0.08 },
  { en: 'VAT', ar: 'الضريبة', width: 0.13 },
  { en: 'Total incl. VAT', ar: 'الإجمالي', width: 0.17 },
];

export interface TaxDocumentHeading {
  title: { ar: string; en: string };
  number: { ar: string; en: string };
  /** Printed after the number: what a note refers to and why it was issued. */
  extra?: { ar: string; en: string; value: string }[];
}

type Row = { en: string; ar: string; value: string };

/**
 * What every layout of a Saudi tax document prints, with each label in both languages. All figures
 * and the seller's identity are the ones frozen on the invoice; the QR is the one ZATCA reporting
 * returned.
 */
export function taxDocumentParts(
  data: InvoiceDocumentData,
  tax: InvoiceDocumentTax,
  heading: TaxDocumentHeading,
) {
  const amount = (value: number) => money(value, data.currency);
  const rows = (...entries: [string, string, string | null | undefined][]) =>
    entries.flatMap(([en, ar, value]): Row[] =>
      value ? [{ en, ar, value }] : [],
    );
  const v = data.visit ?? null;
  const credited = data.zatca?.creditNotes?.join(', ') || null;
  const issued = new Date(data.zatca?.issuedAt ?? data.issuedAt);

  const seller = rows(
    ['Seller', 'البائع', tax.sellerLegalNameAr],
    ['Seller (English)', 'البائع بالإنجليزية', tax.sellerLegalNameEn],
    ['VAT registration number', 'الرقم الضريبي', tax.vatNumber],
    ['Commercial registration', 'السجل التجاري', tax.crNumber],
    ['Address', 'العنوان', tax.address],
    [
      'Contact',
      'التواصل',
      joinContact(data.clinic.contactEmail, data.clinic.contactPhone),
    ],
  );
  const details = [
    { ...heading.number, value: data.invoiceNumber },
    ...(heading.extra ?? []),
    ...rows(
      [
        'Issue date and time',
        'تاريخ ووقت الإصدار',
        RIYADH_DATE_TIME.format(issued),
      ],
      // A voided invoice that ZATCA holds is not "void": it is credited.
      [
        'Status',
        'الحالة',
        credited && data.status === 'VOID' ? null : data.status,
      ],
      ['Credited by', 'صدر بشأنها إشعار دائن', credited],
      ['Currency', 'العملة', data.currency],
      // One script per value: a number beside Arabic text would be reordered around it.
      ['Customer', 'العميل', data.patient?.name],
      ['Customer phone', 'هاتف العميل', data.patient?.phone],
      ['Customer email', 'بريد العميل', data.patient?.email],
      ['National ID', 'رقم الهوية الوطنية', tax.buyerIdentityNumber],
      ['Branch', 'الفرع', v?.branchName],
      ['Branch phone', 'هاتف الفرع', v?.branchName ? v.branchPhone : null],
      ['Doctor', 'الطبيب', v?.doctorName],
      ['Payment status', 'حالة الدفع', v?.paymentStatus],
      ['Payment method', 'طريقة الدفع', v?.paymentMethods?.join(', ')],
    ),
  ];

  const discounted = v && (v.discount ?? 0) > 0 && v.subtotal != null;
  const reasons = [
    ...new Set(tax.lines.map((l) => l.exemptionReason).filter(Boolean)),
  ] as string[];
  const totals = rows(
    [
      'Subtotal before discount',
      'المجموع قبل الخصم',
      discounted ? amount(v.subtotal!) : null,
    ],
    ['Discount', 'الخصم', discounted ? `-${amount(v.discount!)}` : null],
    ['Total excl. VAT', 'الإجمالي بدون الضريبة', amount(tax.taxableAmount)],
    ...tax.categories.map((c): [string, string, string] =>
      c.ratePercent === 0
        ? [
            'Zero-rated amount',
            'مبلغ خاضع للنسبة الصفرية',
            amount(c.taxableAmount),
          ]
        : [
            `VAT ${c.ratePercent}%`,
            `ضريبة القيمة المضافة ${c.ratePercent}%`,
            amount(c.taxAmount),
          ],
    ),
    ['Total VAT', 'إجمالي الضريبة', amount(tax.taxAmount)],
    ...reasons.map((code): [string, string, string] => {
      const text = EXEMPTION_REASON_TEXT[code];
      return [
        'Zero rate reason',
        'سبب النسبة الصفرية',
        text ? `${code} — ${text.ar} | ${text.en}` : code,
      ];
    }),
    [
      'Rounding',
      'فرق التقريب',
      tax.roundingAmount !== 0 ? amount(tax.roundingAmount) : null,
    ],
    ['Total incl. VAT', 'الإجمالي شامل الضريبة', amount(data.total)],
    ['Paid', 'المدفوع', v && v.paid != null ? amount(v.paid) : null],
    [
      'Balance due',
      'المتبقي',
      v && v.balanceDue != null ? amount(v.balanceDue) : null,
    ],
  );

  const code = data.zatca?.printable ? data.zatca.qrCodeData : null;
  const qr: DocumentBlock | null = code
    ? {
        type: 'qr',
        value: code,
        caption: { ar: 'رمز الفاتورة الإلكترونية', en: 'E-invoice QR code' },
      }
    : null;
  const title: DocumentBlock = { type: 'bilingualTitle', ...heading.title };
  return { title, seller, details, totals, qr };
}

/** The A4 tax document (invoice or note). Nothing is computed beyond a unit price for display. */
export function taxDocumentBlocks(
  data: InvoiceDocumentData,
  tax: InvoiceDocumentTax,
  heading: TaxDocumentHeading,
): DocumentBlock[] {
  const amount = (value: number) => money(value, data.currency);
  const { title, seller, details, totals, qr } = taxDocumentParts(
    data,
    tax,
    heading,
  );
  return [
    title,
    // At the top, so it is on the first page however long the invoice is.
    ...(qr ? [qr, { type: 'spacer' as const }] : []),
    { type: 'heading', text: data.clinic.name },
    { type: 'bilingualRows', rows: seller },
    { type: 'spacer' },
    { type: 'bilingualRows', rows: details },
    { type: 'spacer' },
    {
      type: 'bilingualTable',
      columns: TAX_COLUMNS,
      rows: data.items.map((item, i) => {
        const line = tax.lines[i];
        return [
          item.description,
          String(item.quantity),
          amount(line.netAmount / item.quantity),
          amount(line.netAmount),
          `${line.ratePercent}%`,
          amount(line.taxAmount),
          amount(line.grossAmount),
        ];
      }),
    },
    { type: 'spacer' },
    { type: 'bilingualRows', rows: totals },
  ];
}
