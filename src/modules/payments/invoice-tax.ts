import {
  IDENTITY_NUMBER_PATTERNS,
  type IdentityDocumentType,
} from '../../common/validators/identity-document';
import { lineNetCents } from './invoice-refund-math';

/**
 * Saudi VAT on a clinic invoice (spec 021, plan §D.7). Pure, integer halalas, and the ONE place
 * that decides a rate or a rounding.
 *
 * Prices are VAT-INCLUSIVE: the invoice total never changes, VAT is taken out of it.
 *   line:     net = half-up(gross / (1 + rate)), VAT = gross − net
 *   category: taxable = Σ line net, VAT = half-up(taxable × rate)  (the printed VAT)
 *   payable:  taxable + VAT + payable rounding = invoice total
 * The category VAT may differ from the sum of the line VATs, so some totals only balance through
 * the payable rounding: one 10.00 line is 8.70 + 1.31 − 0.01.
 *
 * NOT YET CONFIRMED against Wafeq: `npm run zatca:sim-spike -- documents` compares these figures
 * with Wafeq's own. If they differ, the rounding functions below are what changes.
 */

export const TAX_TREATMENTS = ['STANDARD', 'ZERO_HEALTHCARE_CITIZEN'] as const;
export type TaxTreatment = (typeof TAX_TREATMENTS)[number];

/** UNTDID 5305: S = standard rated, Z = zero rated. */
export type TaxCategory = 'S' | 'Z';

export const STANDARD_VAT_RATE_BP = 1500;
export const HEALTHCARE_CITIZEN_EXEMPTION = 'VATEX-SA-HEA';
/** The wording ZATCA expects beside each exemption reason code, on the filed and printed document. */
export const EXEMPTION_REASON_TEXT: Record<string, { ar: string; en: string }> =
  {
    [HEALTHCARE_CITIZEN_EXEMPTION]: {
      ar: 'الخدمات الصحية الخاصة للمواطنين',
      en: 'Private healthcare to citizen',
    },
  };

export interface TaxClassification {
  category: TaxCategory;
  /** Basis points: 1500 = 15 %. */
  rateBp: number;
  exemptionReason: string | null;
}

export interface TaxBuyer {
  name?: string | null;
  identityType?: IdentityDocumentType | null;
  identityNumber?: string | null;
}

export interface TaxableLineInput {
  key: string;
  /** The booked price of the line. Only its proportion matters when the lines miss the total. */
  priceCents: number;
  treatment: TaxTreatment;
}

/** A line split into taxable amount and VAT. `grossCents = netCents + taxCents`. */
export interface TaxedLine extends TaxClassification {
  key: string;
  grossCents: number;
  netCents: number;
  taxCents: number;
}

export interface TaxCategoryTotal extends TaxClassification {
  taxableCents: number;
  /** The VAT of the category as ZATCA computes it: on the taxable total. */
  taxCents: number;
  /** Σ of the line VATs; can differ from `taxCents` by rounding. */
  lineTaxCents: number;
}

export interface TaxSummary {
  breakdown: TaxCategoryTotal[];
  taxableCents: number;
  taxCents: number;
  payableRoundingCents: number;
  totalCents: number;
}

export interface InvoiceTax extends TaxSummary {
  lines: TaxedLine[];
  /** A zero-rated healthcare line obliges the invoice to name the buyer and their national ID. */
  buyerIdentityRequired: boolean;
}

/**
 * Zero-rated private healthcare applies to a named Saudi citizen only. Anyone else — including a
 * citizen whose record lacks a name or a valid national ID — pays the standard rate.
 */
export function classifyLine(
  treatment: TaxTreatment,
  buyer: TaxBuyer | null | undefined,
): TaxClassification {
  if (treatment === 'ZERO_HEALTHCARE_CITIZEN' && isNamedCitizen(buyer)) {
    return {
      category: 'Z',
      rateBp: 0,
      exemptionReason: HEALTHCARE_CITIZEN_EXEMPTION,
    };
  }
  if (treatment !== 'STANDARD' && treatment !== 'ZERO_HEALTHCARE_CITIZEN') {
    throw new RangeError(`Unknown tax treatment: ${String(treatment)}`);
  }
  return { category: 'S', rateBp: STANDARD_VAT_RATE_BP, exemptionReason: null };
}

function isNamedCitizen(buyer: TaxBuyer | null | undefined): boolean {
  return (
    !!buyer?.name?.trim() &&
    buyer.identityType === 'NATIONAL_ID' &&
    IDENTITY_NUMBER_PATTERNS.NATIONAL_ID.test(buyer.identityNumber ?? '')
  );
}

/** The taxable amount inside a VAT-inclusive amount, half-up to the halala. */
export function netFromGrossCents(grossCents: number, rateBp: number): number {
  return divideHalfUp(BigInt(grossCents) * 10_000n, BigInt(10_000 + rateBp));
}

/** VAT on a taxable amount, half-up to the halala. */
export function vatOnNetCents(netCents: number, rateBp: number): number {
  return divideHalfUp(BigInt(netCents) * BigInt(rateBp), 10_000n);
}

/** Non-negative operands only. */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

/** Document totals of already split lines. Shared by invoices and credit notes. */
export function summariseTax(
  lines: readonly TaxedLine[],
  totalCents: number,
): TaxSummary {
  const groups = new Map<string, TaxCategoryTotal>();
  for (const line of lines) {
    const id = `${line.category}:${line.rateBp}:${line.exemptionReason ?? ''}`;
    const group = groups.get(id) ?? {
      category: line.category,
      rateBp: line.rateBp,
      exemptionReason: line.exemptionReason,
      taxableCents: 0,
      taxCents: 0,
      lineTaxCents: 0,
    };
    group.taxableCents += line.netCents;
    group.lineTaxCents += line.taxCents;
    groups.set(id, group);
  }
  const breakdown = [...groups.values()];
  for (const group of breakdown) {
    group.taxCents = vatOnNetCents(group.taxableCents, group.rateBp);
  }
  const taxableCents = breakdown.reduce((s, g) => s + g.taxableCents, 0);
  const taxCents = breakdown.reduce((s, g) => s + g.taxCents, 0);
  return {
    breakdown,
    taxableCents,
    taxCents,
    payableRoundingCents: totalCents - taxableCents - taxCents,
    totalCents,
  };
}

/**
 * The VAT of an invoice. `totalCents` is the authoritative amount: when the line prices do not add
 * up to it (a booking-level price change) the difference is spread over the lines in proportion,
 * exactly as invoice refunds already value them.
 *
 * A zero total yields zero figures; whether such an invoice is reported at all is the caller's call.
 */
export function computeInvoiceTax(input: {
  totalCents: number;
  lines: readonly TaxableLineInput[];
  buyer?: TaxBuyer | null;
}): InvoiceTax {
  const { totalCents, lines, buyer } = input;
  assertCents('totalCents', totalCents);
  lines.forEach((l) => assertCents('priceCents', l.priceCents));
  if (lines.length === 0 && totalCents > 0) {
    throw new RangeError('An invoice with an amount needs at least one line');
  }

  const grosses = lineNetCents(
    lines.map((l) => l.priceCents),
    totalCents,
  );
  const taxed = lines.map((line, i): TaxedLine => {
    const classification = classifyLine(line.treatment, buyer);
    const grossCents = grosses[i];
    const netCents = netFromGrossCents(grossCents, classification.rateBp);
    return {
      key: line.key,
      ...classification,
      grossCents,
      netCents,
      taxCents: grossCents - netCents,
    };
  });

  return {
    lines: taxed,
    ...summariseTax(taxed, totalCents),
    buyerIdentityRequired: taxed.some(
      (l) => l.exemptionReason === HEALTHCARE_CITIZEN_EXEMPTION,
    ),
  };
}

export function assertCents(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer of halalas`);
  }
}
