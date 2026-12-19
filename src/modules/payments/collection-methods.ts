import { fromCents, toCents } from '../../common/utils/money.util';
import { CARD_TYPES } from './card-types';
import { COUNTER_PAYMENT_GATEWAY } from './payments.constants';

/**
 * "Collected by payment method": the ONE definition behind the Daily cash close,
 * the Cash shift and the totals of the payments page, so a payment is never cash
 * on one screen and something else on another.
 *
 * Every payment row belongs to exactly one method. A mixed payment is stored as
 * one row per method (`payments.split_group_id`), so each part counts under its
 * own method and the parts add up to what was collected, once.
 */

/** The invoice screens' order (PaymentEntry / split payment): cash, card, bank transfer, online. */
export const COLLECTION_METHOD_ORDER = [
  'cash',
  'card',
  'bank_transfer',
  'online',
] as const;

/** `other`: a recorded method outside the list. It is reported, never dropped or guessed. */
export type CollectionMethod =
  | (typeof COLLECTION_METHOD_ORDER)[number]
  | 'other';

/** What a register itself takes; online money is paid to the gateway, not at the counter. */
export const COUNTER_COLLECTION_METHODS = [
  'cash',
  'card',
  'bank_transfer',
] as const satisfies readonly CollectionMethod[];

/** The method of a `payments` row aliased `p`. */
export const COLLECTION_METHOD_SQL = `CASE
    WHEN p."gateway" <> '${COUNTER_PAYMENT_GATEWAY}' THEN 'online'
    WHEN p."gateway" = '${COUNTER_PAYMENT_GATEWAY}'
     AND p."payment_method" IN ('cash', 'card', 'bank_transfer') THEN p."payment_method"
    ELSE 'other' END`;

/** The scheme the cashier selected, for an in-clinic card payment; NULL for anything else. */
export const COLLECTION_CARD_TYPE_SQL = `CASE
    WHEN p."gateway" = '${COUNTER_PAYMENT_GATEWAY}' AND p."payment_method" = 'card'
    THEN p."card_type" END`;

export interface CollectionRow {
  method: string;
  card_type: string | null;
  amount: string;
  n: number;
}

export interface CollectionLine {
  method: CollectionMethod;
  amount: number;
  count: number;
  /** Card only: the amount per card scheme, every scheme listed (0 when unused). */
  cardTypes?: Array<{ cardType: string; amount: number; count: number }>;
}

export interface Collections {
  /** Every method of the screen, 0 included; `other` only when there is such money. */
  collections: CollectionLine[];
  /** The sum of `collections`, before refunds. */
  collectedTotal: number;
}

const sumCents = (rows: readonly CollectionRow[]) =>
  rows.reduce((s, r) => s + toCents(r.amount), 0);
const sumCount = (rows: readonly CollectionRow[]) =>
  rows.reduce((s, r) => s + r.n, 0);

/** Grouped rows → the lines every screen shows, and their total (integer cents). */
export function toCollections(
  rows: readonly CollectionRow[],
  methods: readonly CollectionMethod[] = COLLECTION_METHOD_ORDER,
): Collections {
  const listed = new Set<string>(methods);
  const others = rows.filter((r) => !listed.has(r.method));
  const collections = methods.map((method): CollectionLine => {
    const of = rows.filter((r) => r.method === method);
    return {
      method,
      amount: fromCents(sumCents(of)),
      count: sumCount(of),
      ...(method === 'card' ? { cardTypes: cardTypeLines(of) } : {}),
    };
  });
  if (others.length > 0) {
    collections.push({
      method: 'other',
      amount: fromCents(sumCents(others)),
      count: sumCount(others),
    });
  }
  return { collections, collectedTotal: fromCents(sumCents(rows)) };
}

function cardTypeLines(rows: readonly CollectionRow[]) {
  const typeOf = (r: CollectionRow) => r.card_type ?? 'other';
  // A scheme outside today's list (older data) is still shown, never dropped.
  const types = new Set<string>([...CARD_TYPES, ...rows.map(typeOf)]);
  return [...types].map((cardType) => {
    const of = rows.filter((r) => typeOf(r) === cardType);
    return { cardType, amount: fromCents(sumCents(of)), count: sumCount(of) };
  });
}
