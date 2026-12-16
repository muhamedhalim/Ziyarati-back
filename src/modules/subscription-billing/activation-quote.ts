import { toCents } from '../../common/utils/money.util';
/**
 * Activation quote — what a clinic pays to leave its free trial
 * (subscription audit 2026-11-11, SUB-04 / SUB-13, owner decision D3).
 *
 * The trial itself is unlimited and never reset. At activation the clinic pays
 * the plan price PLUS what it used during the trial above the chosen plan's
 * limits, at the catalog unit price, with a breakdown shown before payment.
 *
 * Since the activation gate (2026-11-29) new quotes price MONTHLY METERS only:
 * excess capacity must be resolved (upgrade, add-on or removal) instead. The
 * `capacity` rule below still describes invoices issued before that.
 *
 * This file is PURE: every read has already happened. The rules:
 *
 *  - `credit` items (monthly meters: appointments, WhatsApp messages, campaigns,
 *    AI tokens): the overage is `window usage − plan limit`, charged once.
 *  - `capacity` items (counts/bytes: branches, seats, patients, KB files, …):
 *    the overage is `live count − plan limit`, but capped at what was CREATED
 *    inside the trial window — a clinic is never billed for what it already had
 *    before its window started (decision A1).
 *  - A null plan limit is unlimited: nothing to charge.
 *  - Charged in whole catalog units (`ceil(overage / unitSize)`); an item with
 *    no active price, or priced in another currency, is listed as NOT charged
 *    (decision A3) rather than guessed.
 *  - Money is integer minor units end to end; the invoice amount is the sum.
 */

export type QuoteItemKind = 'credit' | 'capacity';

export interface ItemMeasure {
  itemKey: string;
  kind: QuoteItemKind;
  /** credit: usage inside the window. capacity: the live total now. */
  used: number;
  /** capacity only: how many of the live total were created inside the window. */
  createdInWindow: number;
  /** The chosen plan's limit in the item's raw units; null = unlimited. */
  limit: number | null;
}

export interface CatalogPrice {
  itemKey: string;
  /** Raw units per catalog unit (bytes per MB, tokens per 1k, …). */
  unitSize: number;
  unitPriceMinor: number;
  currency: string;
}

export type NotChargedReason = 'NO_PRICE' | 'CURRENCY_MISMATCH';

export interface OverageLine {
  itemKey: string;
  kind: QuoteItemKind;
  /** Usage (credit) or live count (capacity) at the end of the window. */
  used: number;
  included: number;
  /** Raw units above the limit that are being charged for. */
  overage: number;
  /** Whole catalog units billed. */
  units: number;
  unitSize: number;
  unitPriceMinor: number;
  amountMinor: number;
}

export interface NotCharged {
  itemKey: string;
  overage: number;
  reason: NotChargedReason;
}

export interface OverageResult {
  lines: OverageLine[];
  notCharged: NotCharged[];
  totalMinor: number;
}

/** Raw units over the limit for one measurement (0 when unlimited or within it). */
export function overageUnits(m: ItemMeasure): number {
  if (m.limit === null) return 0;
  const over = Math.max(0, m.used - m.limit);
  return m.kind === 'capacity'
    ? Math.min(over, Math.max(0, m.createdInWindow))
    : over;
}

export function priceOverage(
  measures: readonly ItemMeasure[],
  catalog: ReadonlyMap<string, CatalogPrice>,
  currency: string,
): OverageResult {
  const lines: OverageLine[] = [];
  const notCharged: NotCharged[] = [];

  for (const m of measures) {
    const overage = overageUnits(m);
    if (overage <= 0) continue;

    const price = catalog.get(m.itemKey);
    if (!price || price.unitSize <= 0 || price.unitPriceMinor <= 0) {
      notCharged.push({ itemKey: m.itemKey, overage, reason: 'NO_PRICE' });
      continue;
    }
    if (price.currency.toUpperCase() !== currency.toUpperCase()) {
      notCharged.push({
        itemKey: m.itemKey,
        overage,
        reason: 'CURRENCY_MISMATCH',
      });
      continue;
    }

    const units = Math.ceil(overage / price.unitSize);
    lines.push({
      itemKey: m.itemKey,
      kind: m.kind,
      used: m.used,
      included: m.limit ?? 0,
      overage,
      units,
      unitSize: price.unitSize,
      unitPriceMinor: price.unitPriceMinor,
      amountMinor: units * price.unitPriceMinor,
    });
  }

  // Code-unit order, not locale order: the same lines in the same order on every server.
  lines.sort((a, b) =>
    a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0,
  );
  return {
    lines,
    notCharged,
    totalMinor: lines.reduce((sum, l) => sum + l.amountMinor, 0),
  };
}

/** `'199.00'` (numeric column) → 19900. Rounds, so float noise can never leak into money. */
export function toMinor(major: string | number): number {
  return toCents(major);
}

export function fromMinor(minor: number): number {
  return minor / 100;
}

/** The `YYYY-MM` buckets a window touches (UTC, like the usage meter). */
export function monthsTouched(start: Date, end: Date): string[] {
  const out: string[] = [];
  const cursor = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1),
  );
  const last = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1);
  while (cursor.getTime() <= last) {
    out.push(
      `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`,
    );
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return out;
}
