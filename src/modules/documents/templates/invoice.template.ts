import { DocumentBlock, DocumentTemplate } from '../document-blocks';

/**
 * Spec 014 (Clinic Platform Completion) — T094 (US12, FR-I002, FR-I006).
 *
 * Renders from data the caller already assembled and authorized — this
 * template performs no data access of its own (no repository, no tenant
 * context). Every field in FR-I002 is laid out; NO tax line is ever produced
 * (FR-I006 — nothing records one, so none may be invented). A DISCOUNT line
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

export interface InvoiceDocumentData {
  clinic: InvoiceDocumentClinic;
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

function money(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

function joinContact(email?: string | null, phone?: string | null): string {
  return [email, phone].filter(Boolean).join(' · ') || '—';
}

export class InvoiceTemplate implements DocumentTemplate {
  toBlocks(rawData: unknown, locale: 'ar' | 'en'): DocumentBlock[] {
    const data = rawData as InvoiceDocumentData;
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
        value: [
          data.patient.name,
          joinContact(data.patient.email, data.patient.phone),
        ]
          .filter(Boolean)
          .join(' — '),
      });
    }

    const v = data.visit ?? null;
    if (v?.branchName) {
      invoiceRows.push({
        label: t.branch,
        value: [v.branchName, v.branchPhone].filter(Boolean).join(' · '),
      });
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
