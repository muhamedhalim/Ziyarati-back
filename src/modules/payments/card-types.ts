import { COUNTER_PAYMENT_GATEWAY } from './payments.constants';

/** The card types a card payment can be classified (and filtered) by. */
export const CARD_TYPES = ['mada', 'gcc', 'visa', 'mastercard'] as const;
export type CardType = (typeof CARD_TYPES)[number];

/**
 * Online payments are classified by what the GATEWAY reported
 * (`payments.payment_method`, lower-cased scheme name) — never by anything a
 * client sends. `gcc` covers the other GCC domestic debit networks. A scheme
 * not listed here (amex, wallets, …) has no card type.
 */
const GATEWAY_SCHEMES: Record<CardType, readonly string[]> = {
  mada: ['mada'],
  gcc: ['gcc', 'gccnet', 'knet', 'benefit', 'naps', 'omannet'],
  visa: ['visa'],
  mastercard: ['mastercard', 'master'],
};

/**
 * The card type of one payment. A counter payment carries what the cashier
 * selected (`card_type`); an online payment carries the gateway's scheme.
 */
export function cardTypeOf(p: {
  gateway: string | null;
  payment_method: string | null;
  card_type: string | null;
}): CardType | null {
  if (p.gateway === COUNTER_PAYMENT_GATEWAY) {
    return (p.card_type as CardType | null) ?? null;
  }
  const scheme = (p.payment_method ?? '').toLowerCase();
  return CARD_TYPES.find((t) => GATEWAY_SCHEMES[t].includes(scheme)) ?? null;
}

/** The SQL twin of {@link cardTypeOf} for a `payments` row aliased `p`. */
export function cardTypeSql(p: string): string {
  const whens = CARD_TYPES.map(
    (t) =>
      `WHEN lower(${p}."payment_method") IN (${GATEWAY_SCHEMES[t].map((s) => `'${s}'`).join(', ')}) THEN '${t}'`,
  ).join(' ');
  return `(CASE WHEN ${p}."gateway" = '${COUNTER_PAYMENT_GATEWAY}' THEN ${p}."card_type" ELSE CASE ${whens} END END)`;
}
