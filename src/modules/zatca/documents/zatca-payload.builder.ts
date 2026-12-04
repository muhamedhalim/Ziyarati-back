import { fromCents } from '../../../common/utils/money.util';
import {
  EXEMPTION_REASON_TEXT,
  HEALTHCARE_CITIZEN_EXEMPTION,
} from '../../payments/invoice-tax';
import type {
  WafeqCustomer,
  WafeqDocumentInput,
  WafeqLine,
  WafeqSupplier,
  WafeqTax,
} from '../wafeq/wafeq-zatca.types';

/**
 * Turns the FROZEN figures of an invoice into the document Wafeq files (spec 021). Pure: no
 * database, no clock. It computes no VAT — it states the figures already stored, and refuses
 * (`ZatcaBuildError`) rather than sending something incomplete.
 *
 * Personal data is minimised: the buyer is named only where ZATCA requires it, i.e. a zero-rated
 * healthcare line.
 */

export interface ZatcaInvoiceSource {
  documentNumber: string;
  currency: string;
  issuedAt: Date;
  totalCents: number;
  lines: Array<{
    description: string;
    quantity: number;
    /** The line's VAT-inclusive amount after any gap was spread over the lines. */
    grossCents: number;
    category: 'S' | 'Z';
    rateBp: number;
    exemptionReason: string | null;
  }>;
  supplier: {
    legalNameAr: string | null;
    legalNameEn: string | null;
    crNumber: string | null;
    buildingNumber: string | null;
    street: string | null;
    additionalStreet: string | null;
    district: string | null;
    city: string | null;
    postalCode: string | null;
    province: string | null;
    countryCode: string;
  };
  buyer: {
    name: string | null;
    identityType: string | null;
    identityNumber: string | null;
  } | null;
}

export interface ZatcaCreditNoteSource extends ZatcaInvoiceSource {
  referenceDocumentNumber: string;
  paymentMeansCode: string;
  reason: string;
}

export interface ZatcaPayload {
  document: WafeqDocumentInput;
  language: 'ar';
}

export type ZatcaBuildReason =
  | 'PROFILE_INCOMPLETE'
  | 'CURRENCY_NOT_SAR'
  | 'NO_TAX_FIGURES'
  | 'LINE_TOTAL_MISMATCH'
  | 'BUYER_IDENTITY_MISSING';

export class ZatcaBuildError extends Error {
  constructor(readonly reason: ZatcaBuildReason) {
    super(`The ZATCA document cannot be built: ${reason}`);
  }
}

const RIYADH_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Riyadh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const money = (cents: number) => fromCents(cents).toFixed(2);

function exemptionText(code: string): string | undefined {
  const text = EXEMPTION_REASON_TEXT[code];
  return text && `${text.ar} | ${text.en}`;
}

export function buildSimplifiedInvoice(
  source: ZatcaInvoiceSource,
): ZatcaPayload {
  return buildDocument(source);
}

/** The same document for the amounts taken back, naming the invoice it credits. */
export function buildSimplifiedCreditNote(
  source: ZatcaCreditNoteSource,
): ZatcaPayload {
  const { document, language } = buildDocument(source);
  return {
    language,
    document: {
      ...document,
      reference_document_number: source.referenceDocumentNumber,
      payment_means: {
        code: source.paymentMeansCode,
        issue_reason: source.reason,
      },
    },
  };
}

function buildDocument(source: ZatcaInvoiceSource): ZatcaPayload {
  if (source.currency !== 'SAR') throw new ZatcaBuildError('CURRENCY_NOT_SAR');
  if (source.lines.length === 0) throw new ZatcaBuildError('NO_TAX_FIGURES');
  const sum = source.lines.reduce((s, l) => s + l.grossCents, 0);
  if (sum !== source.totalCents) {
    throw new ZatcaBuildError('LINE_TOTAL_MISMATCH');
  }
  const lines = source.lines.filter((l) => l.grossCents > 0);
  const namedBuyer = lines.some(
    (l) => l.exemptionReason === HEALTHCARE_CITIZEN_EXEMPTION,
  );

  return {
    language: 'ar',
    document: {
      document_number: source.documentNumber,
      currency: source.currency,
      supply_date: RIYADH_DATE.format(source.issuedAt),
      created_ts: source.issuedAt.toISOString(),
      tax_amount_type: 'I',
      supplier: supplier(source.supplier),
      customer: namedBuyer ? citizen(source.buyer) : {},
      line_items: lines.map(line),
    },
  };
}

function supplier(s: ZatcaInvoiceSource['supplier']): WafeqSupplier {
  const name = s.legalNameAr?.trim() || s.legalNameEn?.trim();
  if (
    !name ||
    !/^\d{10}$/.test(s.crNumber ?? '') ||
    !/^\d{4}$/.test(s.buildingNumber ?? '') ||
    !/^\d{5}$/.test(s.postalCode ?? '') ||
    !s.street?.trim() ||
    !s.district?.trim() ||
    !s.city?.trim()
  ) {
    throw new ZatcaBuildError('PROFILE_INCOMPLETE');
  }
  return {
    name,
    identification: { type: 'CRN', value: s.crNumber! },
    address: {
      building: s.buildingNumber!,
      street: s.street,
      ...(s.additionalStreet?.trim()
        ? { additional_street: s.additionalStreet }
        : {}),
      district: s.district,
      city: s.city,
      postal_code: s.postalCode!,
      ...(s.province?.trim() ? { province: s.province } : {}),
      country: s.countryCode.trim(),
    },
  };
}

function citizen(buyer: ZatcaInvoiceSource['buyer']): WafeqCustomer {
  if (
    !buyer?.name?.trim() ||
    buyer.identityType !== 'NATIONAL_ID' ||
    !buyer.identityNumber
  ) {
    throw new ZatcaBuildError('BUYER_IDENTITY_MISSING');
  }
  return {
    name: buyer.name,
    identification: { type: 'NAT', value: buyer.identityNumber },
  };
}

function line(l: ZatcaInvoiceSource['lines'][number]): WafeqLine {
  // A unit price must be exact; otherwise the line is sent as one unit of the whole amount.
  const exact = l.quantity > 0 && l.grossCents % l.quantity === 0;
  const description =
    exact || l.quantity <= 1
      ? l.description
      : `${l.description} ×${l.quantity}`;
  const tax: WafeqTax = {
    type: l.category,
    percent: String(l.rateBp / 100),
    ...(l.exemptionReason
      ? {
          exemption_reason: l.exemptionReason,
          exemption_reason_text: exemptionText(l.exemptionReason),
        }
      : {}),
  };
  return {
    description,
    item: description,
    quantity: exact ? String(l.quantity) : '1',
    unit_price: money(exact ? l.grossCents / l.quantity : l.grossCents),
    tax,
  };
}
