/**
 * Claim item net computation (spec 020, task T119; IG-CHK037, FIN-CHK005; V2.7 §3.5).
 *
 *   net = (quantity x unit price) x factor + tax        (factor defaults to 1, tax defaults to 0)
 *
 * Money is computed in INTEGER MINOR UNITS (two decimals) with a half-up rounding applied ONCE, to the product, before
 * the tax is added. No floating point arithmetic touches an amount: quantity and factor (four decimals at most, like the
 * columns) are scaled to integers and the product is formed with BigInt. The result matches the database CHECK
 * `CHK_nphies_claim_items_net` (tolerance 0.01).
 *
 * Package rule (project decision PD-5-01, recorded in phase-5-evidence.md; V2.7 §3.5 says only that a package "accepts the
 * package net"): a PACKAGE line is one line, quantity 1, whose unit price IS the package net; its CHILD lines list the
 * services inside the package with a unit price of 0, so they add nothing and the sum of the nets stays the package net.
 * A child names its package by sequence. This keeps the DB CHECK true for every line without a schema change. If NPHIES
 * answers the package rule differently (MISS-08), this file is the only place that changes.
 */

export class ClaimNetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaimNetError';
  }
}

export interface NetInput {
  quantity: number;
  unitPrice: number;
  /** Defaults to 1. */
  factor?: number;
  /** Defaults to 0. Included in the net. */
  tax?: number;
}

const QTY_SCALE = 10_000n; // quantity and factor have at most four decimals

/** Scales a finite, non-negative decimal with at most `decimals` places to an integer, refusing a longer fraction. */
function scaled(value: number, decimals: number, label: string): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ClaimNetError(`${label} must be a finite, non-negative number.`);
  }
  const factor = 10 ** decimals;
  const n = Math.round(value * factor);
  // A value with more places than the column holds would silently change: refuse it.
  if (Math.abs(n / factor - value) > 1e-9) {
    throw new ClaimNetError(`${label} has more than ${decimals} decimals.`);
  }
  return BigInt(n);
}

/** Integer minor units (two decimals) of an amount, or a `ClaimNetError`. */
export function toMinor(value: number, label = 'amount'): bigint {
  return scaled(value, 2, label);
}

export function fromMinor(minor: bigint): number {
  return Number(minor) / 100;
}

/** Half-up integer division of non-negative numbers. */
function divRoundHalfUp(n: bigint, d: bigint): bigint {
  return (n * 2n + d) / (d * 2n);
}

/** The item net in minor units. */
export function computeItemNetMinor(input: NetInput): bigint {
  const qty = scaled(input.quantity, 4, 'quantity');
  const factor = scaled(input.factor ?? 1, 4, 'factor');
  if (qty === 0n) throw new ClaimNetError('quantity must be positive.');
  if (factor === 0n) throw new ClaimNetError('factor must be positive.');
  const unit = toMinor(input.unitPrice, 'unit price');
  const tax = toMinor(input.tax ?? 0, 'tax');
  // (qty x unit) x factor, in minor units: qty and factor each carry a 10^4 scale.
  const product = divRoundHalfUp(unit * qty * factor, QTY_SCALE * QTY_SCALE);
  return product + tax;
}

/** The item net in currency units, two decimals. */
export function computeItemNet(input: NetInput): number {
  return fromMinor(computeItemNetMinor(input));
}

export interface NetLine extends NetInput {
  sequence: number;
  /** A PACKAGE line (see the header). */
  isPackage?: boolean;
  /** The sequence of the package a CHILD line belongs to. */
  packageSequence?: number | null;
}

export interface NetResult {
  sequence: number;
  net: number;
  /** A child of a package: it adds nothing to the total. */
  child: boolean;
}

/** Computes every line and validates the package rule. */
export function computeLines(lines: NetLine[]): {
  lines: NetResult[];
  totalNet: number;
} {
  const bySeq = new Map<number, NetLine>();
  for (const l of lines) {
    if (!Number.isInteger(l.sequence) || l.sequence < 1) {
      throw new ClaimNetError('A sequence is a positive integer.');
    }
    if (bySeq.has(l.sequence)) {
      throw new ClaimNetError(`Duplicate sequence ${l.sequence}.`);
    }
    bySeq.set(l.sequence, l);
  }
  let total = 0n;
  const out: NetResult[] = [];
  for (const l of lines) {
    const child = l.packageSequence !== undefined && l.packageSequence !== null;
    if (child) {
      const pkg = bySeq.get(l.packageSequence as number);
      if (!pkg || !pkg.isPackage) {
        throw new ClaimNetError(
          `Line ${l.sequence} names package ${l.packageSequence}, which is not a package line.`,
        );
      }
      if (l.isPackage) {
        throw new ClaimNetError(
          `Line ${l.sequence} cannot be a package and a child of a package.`,
        );
      }
      if (toMinor(l.unitPrice, 'unit price') !== 0n || (l.tax ?? 0) !== 0) {
        throw new ClaimNetError(
          `Line ${l.sequence} is a package child: its unit price and tax must be 0.`,
        );
      }
    }
    if (l.isPackage && l.quantity !== 1) {
      throw new ClaimNetError(
        `Line ${l.sequence} is a package: its quantity is 1 and its unit price is the package net.`,
      );
    }
    const net = computeItemNetMinor(l);
    if (!child) total += net;
    out.push({ sequence: l.sequence, net: fromMinor(net), child });
  }
  return { lines: out, totalNet: fromMinor(total) };
}
