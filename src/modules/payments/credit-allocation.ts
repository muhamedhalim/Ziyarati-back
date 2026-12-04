import {
  assertCents,
  netFromGrossCents,
  summariseTax,
  type TaxedLine,
  type TaxSummary,
} from './invoice-tax';

/**
 * What a credit note takes back from an invoice's taxed lines (spec 021, plan §D.7). Pure, integer
 * halalas. Each line keeps a running "already credited" figure; crediting the rest of a line takes
 * the exact remainder of its taxable amount and VAT, so LINE figures always net to zero.
 *
 * Document-level VAT does not always: every document, credit notes included, must carry
 * VAT = half-up(its own taxable × rate), so several partial credit notes can add up to a few
 * halalas more or less VAT than the invoice showed. Gross and taxable amounts still net exactly.
 */

export interface CreditedAmounts {
  grossCents: number;
  netCents: number;
  taxCents: number;
}

export interface CreditableLine {
  line: TaxedLine;
  /** Σ of this line over earlier credit notes. */
  credited: CreditedAmounts;
}

export interface CreditRequest {
  key: string;
  /** VAT-inclusive amount to give back on this line. */
  grossCents: number;
}

export interface CreditNoteTax extends TaxSummary {
  lines: TaxedLine[];
}

export const NOTHING_CREDITED: CreditedAmounts = {
  grossCents: 0,
  netCents: 0,
  taxCents: 0,
};

function remaining({ line, credited }: CreditableLine): CreditedAmounts {
  const left = {
    grossCents: line.grossCents - credited.grossCents,
    netCents: line.netCents - credited.netCents,
    taxCents: line.taxCents - credited.taxCents,
  };
  assertCents('remaining gross', left.grossCents);
  assertCents('remaining net', left.netCents);
  assertCents('remaining tax', left.taxCents);
  if (left.netCents + left.taxCents !== left.grossCents) {
    throw new RangeError(`Credited figures of line ${line.key} do not add up`);
  }
  return left;
}

/** The credit note for an amount per line. Crediting more than a line has left is refused. */
export function computeCreditNoteTax(
  lines: readonly CreditableLine[],
  requests: readonly CreditRequest[],
): CreditNoteTax {
  const byKey = new Map(lines.map((l) => [l.line.key, l]));
  const seen = new Set<string>();
  const credited: TaxedLine[] = [];

  for (const request of requests) {
    const target = byKey.get(request.key);
    if (!target) throw new RangeError(`Unknown invoice line ${request.key}`);
    if (seen.has(request.key)) {
      throw new RangeError(`Line ${request.key} is credited twice`);
    }
    seen.add(request.key);
    assertCents('credit amount', request.grossCents);
    if (request.grossCents === 0) continue;

    const left = remaining(target);
    if (request.grossCents > left.grossCents) {
      throw new RangeError(
        `Line ${request.key} has less left than is being credited`,
      );
    }

    let netCents: number;
    if (request.grossCents === left.grossCents) {
      netCents = left.netCents;
    } else {
      // Kept inside what is left of both parts, so no later credit goes negative.
      netCents = Math.min(
        netFromGrossCents(request.grossCents, target.line.rateBp),
        left.netCents,
      );
      netCents = Math.max(netCents, request.grossCents - left.taxCents);
    }
    credited.push({
      ...target.line,
      grossCents: request.grossCents,
      netCents,
      taxCents: request.grossCents - netCents,
    });
  }

  const total = credited.reduce((s, l) => s + l.grossCents, 0);
  return { lines: credited, ...summariseTax(credited, total) };
}

/**
 * Spreads an amount that was refunded without naming services over the lines, in proportion to
 * what each has left. No line gets more than it has left, and the parts add up to the amount.
 */
export function spreadCredit(
  lines: readonly CreditableLine[],
  amountCents: number,
): CreditRequest[] {
  assertCents('amount', amountCents);
  const left = lines.map((l) => remaining(l).grossCents);
  const available = left.reduce((a, b) => a + b, 0);
  if (amountCents > available) {
    throw new RangeError('The invoice has less left than is being credited');
  }
  if (available === 0) return [];

  const shares = left.map((l) =>
    Number((BigInt(amountCents) * BigInt(l)) / BigInt(available)),
  );
  let spare = amountCents - shares.reduce((a, b) => a + b, 0);
  // Fewer spare halalas than lines with room: one each, the largest remainder of room first.
  const order = left
    .map((l, i) => ({ i, room: l - shares[i] }))
    .sort((a, b) => b.room - a.room || a.i - b.i);
  for (const { i, room } of order) {
    if (spare === 0) break;
    if (room === 0) continue;
    shares[i] += 1;
    spare -= 1;
  }
  return lines
    .map((l, i) => ({ key: l.line.key, grossCents: shares[i] }))
    .filter((r) => r.grossCents > 0);
}

/**
 * Which lines give back how much. Services the refund named come first, each up to what the line
 * has left (a refund values a line at its price, the invoice's VAT figures at its share of the
 * total); whatever is still to be credited is spread over what remains. `null` credits the rest of
 * the invoice. The result never exceeds what is left.
 */
export function planCredit(
  lines: readonly CreditableLine[],
  amountCents: number | null,
  named: readonly CreditRequest[] = [],
): CreditRequest[] {
  const left = new Map(lines.map((l) => [l.line.key, remaining(l).grossCents]));
  const available = [...left.values()].reduce((a, b) => a + b, 0);
  let wanted = Math.min(amountCents ?? available, available);
  const taken = new Map<string, number>();
  const take = (key: string, cents: number) => {
    const part = Math.min(cents, left.get(key) ?? 0, wanted);
    if (part <= 0) return;
    taken.set(key, (taken.get(key) ?? 0) + part);
    left.set(key, left.get(key)! - part);
    wanted -= part;
  };
  for (const request of named) take(request.key, request.grossCents);
  // The spread looks at gross amounts only.
  const rest = lines.map((l): CreditableLine => {
    const grossCents = left.get(l.line.key)!;
    return {
      line: { ...l.line, grossCents, netCents: grossCents, taxCents: 0 },
      credited: NOTHING_CREDITED,
    };
  });
  for (const request of spreadCredit(rest, wanted)) {
    take(request.key, request.grossCents);
  }
  return [...taken].map(([key, grossCents]) => ({ key, grossCents }));
}
