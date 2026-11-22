import { allocateLargestRemainder } from '../../common/utils/money.util';

/**
 * How a completed visit's sale amount is spread over its service lines (spec
 * 018, research R5, FR-085). A pure function — the ONE allocation rule: the
 * stored `consultation_sale_lines` and (slice 6) doctor compensation both call
 * it, so a line's share can never be computed two ways.
 *
 * The share of each line is proportional to the line's price snapshot
 * (`appointment_services.price`, integer cents). The parts ALWAYS add up to
 * `totalCents` exactly: each part is the floor of its proportional share and the
 * whole remainder goes to the largest line — ties to the FIRST line by creation
 * order, so `lines` must already be in that order. When every line is priced 0
 * the whole amount goes to the first line. At least one line is required: a
 * visit with no service line is stored as a single unattributed line by the
 * caller, not allocated here.
 */
export function allocateVisitLines(
  totalCents: number,
  lines: ReadonlyArray<{ priceCents: number }>,
): number[] {
  return allocateLargestRemainder(
    totalCents,
    lines.map((l) => l.priceCents),
  );
}
