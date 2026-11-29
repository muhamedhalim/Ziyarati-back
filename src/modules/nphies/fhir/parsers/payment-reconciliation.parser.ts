/**
 * PaymentReconciliation parser (spec 020, task T157; V2.7 §7.7, §9.20; R-22; TXN-CHK030).
 *
 * Reads an inbound `payment-reconciliation` message into the facts the allocation needs. The input is untrusted (R-09):
 * every field is type-checked, nothing throws on shape, and no free text (`disposition`, display strings) is read, because
 * it may carry PHI.
 *
 * Element paths follow core FHIR R4 PaymentReconciliation (`paymentIdentifier`, `paymentDate`, `paymentAmount`, `period`,
 * `detail.request.identifier`, `detail.amount`). Whether NPHIES uses exactly these paths for the allocation, and how the
 * fee components (`component-payment`, `component-early-fee`, `component-nphies-fee`) are laid out, is in the Profiles
 * Excel (MISS-01, T158). So:
 *   - a detail line names its claim only by `request.identifier` (the business identifier, never an internal id);
 *   - fee components are read by the LAST SEGMENT of the extension URL (the three names V2.7 prints), stored as separate
 *     lines, and NEVER netted or added into any amount (T158 defines the arithmetic).
 */

type Json = Record<string, any>;

export const FEE_COMPONENT_NAMES = [
  'component-payment',
  'component-early-fee',
  'component-nphies-fee',
] as const;

export interface ParsedFeeComponent {
  component: (typeof FEE_COMPONENT_NAMES)[number];
  amount: string;
  currency: string | null;
}

export interface ParsedReconciliationDetail {
  claimIdentifier: { system: string; value: string } | null;
  /** Decimal string, never a float. Null when absent or not a number. */
  amount: string | null;
  currency: string | null;
  feeComponents: ParsedFeeComponent[];
}

export interface ParsedPaymentReconciliation {
  bundleId: string;
  messageHeaderId: string;
  /** `MessageHeader.response.identifier`, when the payer sent the advice as a reply to something of ours. */
  responseIdentifier: string | null;
  paymentIdentifier: { system: string | null; value: string } | null;
  /** `YYYY-MM-DD`. */
  paymentDate: string | null;
  /** Decimal string. */
  paymentAmount: string | null;
  currency: string | null;
  period: { start?: string; end?: string } | null;
  details: ParsedReconciliationDetail[];
}

export type ParseReconciliationResult =
  | { ok: true; value: ParsedPaymentReconciliation }
  | { ok: false; reason: 'NOT_A_RECONCILIATION' | 'MALFORMED' };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL = /^\d{1,12}(\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= 255 ? v : null;

/** A FHIR decimal as a string with at most two decimals, or null. Accepts a JSON number (value 80 or 80.5). */
function decimalString(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
    const fixed = v.toFixed(2);
    return Math.abs(Number(fixed) - v) < 1e-9 ? fixed : null;
  }
  if (typeof v === 'string' && DECIMAL.test(v)) return v;
  return null;
}

function money(v: unknown): { amount: string | null; currency: string | null } {
  const m = (v ?? {}) as Json;
  return {
    amount: decimalString(m.value),
    currency:
      typeof m.currency === 'string' && CURRENCY.test(m.currency)
        ? m.currency
        : null,
  };
}

function idOf(v: unknown): { system: string | null; value: string } | null {
  const i = (v ?? {}) as Json;
  const value = str(i.value);
  return value ? { system: str(i.system), value } : null;
}

export function parsePaymentReconciliation(
  bytes: Buffer,
): ParseReconciliationResult {
  let doc: Json;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.entry)) {
    return { ok: false, reason: 'MALFORMED' };
  }
  const resources: Json[] = doc.entry.map((e: Json) => e?.resource ?? {});
  const header = resources[0];
  const pr = resources.find((r) => r?.resourceType === 'PaymentReconciliation');
  if (!pr) return { ok: false, reason: 'NOT_A_RECONCILIATION' };
  if (
    !header ||
    header.resourceType !== 'MessageHeader' ||
    !GUID.test(String(doc.id ?? '')) ||
    !GUID.test(String(header.id ?? ''))
  ) {
    return { ok: false, reason: 'MALFORMED' };
  }

  const total = money(pr.paymentAmount);
  const period =
    pr.period && typeof pr.period === 'object'
      ? {
          ...(typeof pr.period.start === 'string'
            ? { start: pr.period.start }
            : {}),
          ...(typeof pr.period.end === 'string' ? { end: pr.period.end } : {}),
        }
      : null;

  const details: ParsedReconciliationDetail[] = (
    Array.isArray(pr.detail) ? pr.detail : []
  ).map((d: Json) => {
    const amt = money(d?.amount);
    const idRaw = idOf(d?.request?.identifier);
    const fees: ParsedFeeComponent[] = [];
    for (const x of Array.isArray(d?.extension) ? d.extension : []) {
      const last = String(x?.url ?? '')
        .split('/')
        .pop();
      const name = FEE_COMPONENT_NAMES.find((n) => n === last);
      if (!name) continue;
      const fee = money(x.valueMoney);
      if (fee.amount !== null) {
        fees.push({
          component: name,
          amount: fee.amount,
          currency: fee.currency,
        });
      }
    }
    return {
      claimIdentifier:
        idRaw && idRaw.system
          ? { system: idRaw.system, value: idRaw.value }
          : null,
      amount: amt.amount,
      currency: amt.currency,
      feeComponents: fees,
    };
  });

  return {
    ok: true,
    value: {
      bundleId: doc.id,
      messageHeaderId: header.id,
      responseIdentifier:
        typeof header.response?.identifier === 'string'
          ? header.response.identifier
          : null,
      paymentIdentifier: idOf(pr.paymentIdentifier),
      paymentDate:
        typeof pr.paymentDate === 'string' && DATE.test(pr.paymentDate)
          ? pr.paymentDate
          : null,
      paymentAmount: total.amount,
      currency: total.currency,
      period: period && Object.keys(period).length ? period : null,
      details,
    },
  };
}
