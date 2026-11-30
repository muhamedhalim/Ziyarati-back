import { allocateLargestRemainder } from '../../common/utils/money.util';

/**
 * The arithmetic of an invoice (service-by-service) refund. Pure, integer cents.
 */

/**
 * What each invoice line is actually worth: the invoice total split over the
 * lines in proportion to their price. Equal to the line prices whenever they add
 * up to the total; when the invoice total differs (a booking-level price change)
 * the lines still add up to exactly what was invoiced.
 */
export function lineNetCents(
  linePriceCents: readonly number[],
  invoiceTotalCents: number,
): number[] {
  if (linePriceCents.length === 0) return [];
  return allocateLargestRemainder(
    Math.max(invoiceTotalCents, 0),
    linePriceCents.map((c) => Math.max(c, 0)),
  );
}

export interface LineAmount {
  invoiceItemId: string;
  amountCents: number;
}

export interface RefundSource {
  paymentId: string;
  /** What this payment can still give back (pending refunds already deducted). */
  availableCents: number;
}

export interface RefundLeg {
  paymentId: string;
  amountCents: number;
  lines: LineAmount[];
}

export interface RefundPlan {
  /** What goes back to the customer. */
  totalCents: number;
  /** What the selected services are worth (still unrefunded). */
  selectedCents: number;
  /** The money still held is less than the selected services are worth. */
  capped: boolean;
  /** One entry per selected line, in order; 0 when the money ran out before it. */
  lines: LineAmount[];
  /** The refunds to create: one per payment that gives money back. */
  legs: RefundLeg[];
}

/**
 * Plans the refund of `selected` lines (their unrefunded value) from `sources`
 * (in the order they should be drawn on).
 *
 * The total is never more than the sources hold. When they hold less than the
 * selection is worth, lines are covered in order and the last ones get less.
 */
export function planRefund(
  selected: readonly LineAmount[],
  sources: readonly RefundSource[],
): RefundPlan {
  const selectedCents = selected.reduce((s, l) => s + l.amountCents, 0);
  const availableCents = sources.reduce(
    (s, p) => s + Math.max(p.availableCents, 0),
    0,
  );
  const totalCents = Math.min(selectedCents, availableCents);

  let left = totalCents;
  const lines = selected.map((l) => {
    const amountCents = Math.min(l.amountCents, left);
    left -= amountCents;
    return { invoiceItemId: l.invoiceItemId, amountCents };
  });

  const queue = lines.filter((l) => l.amountCents > 0).map((l) => ({ ...l }));
  const legs: RefundLeg[] = [];
  let next = 0;
  for (const source of sources) {
    let room = Math.max(source.availableCents, 0);
    const leg: RefundLeg = {
      paymentId: source.paymentId,
      amountCents: 0,
      lines: [],
    };
    while (room > 0 && next < queue.length) {
      const line = queue[next];
      const take = Math.min(room, line.amountCents);
      leg.lines.push({ invoiceItemId: line.invoiceItemId, amountCents: take });
      leg.amountCents += take;
      room -= take;
      line.amountCents -= take;
      if (line.amountCents === 0) next += 1;
    }
    if (leg.amountCents > 0) legs.push(leg);
  }

  return {
    totalCents,
    selectedCents,
    capped: totalCents < selectedCents,
    lines,
    legs,
  };
}
