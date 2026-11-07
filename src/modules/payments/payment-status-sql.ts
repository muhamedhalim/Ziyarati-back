import { PaymentStatus } from '../../entities/enums';

/**
 * The one definition of "which payments hold money", used by every report,
 * dashboard, reconciliation and settlement query (CQ-02, audit 2026-11-07).
 *
 * Two sets, deliberately distinct:
 *
 *  - COLLECTED: money we still hold. A PARTIALLY_REFUNDED payment keeps
 *    `amount - refunded_amount`; a fully REFUNDED one holds none.
 *  - CAPTURED: money that was charged at some point, including the fully
 *    refunded. Used for gross volume and for "was this ever paid?" guards.
 *
 * The SQL variants render the same values as quoted literals, so hand-written
 * SQL (`WHERE status IN (${COLLECTED_PAYMENT_STATUSES_SQL})`) cannot drift from
 * the typed lists used with TypeORM `In(...)`. The values come from the enum,
 * never from input, so interpolating them is not an injection surface.
 *
 * A source-scan guard (`payment-status-sql.guard.spec.ts`) forbids new inline
 * `'PAID', 'PARTIALLY_REFUNDED'` literals under `src/modules`.
 */
export const COLLECTED_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.PARTIALLY_REFUNDED,
];

export const CAPTURED_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];

/** `'PAID', 'PARTIALLY_REFUNDED'` — for use inside `status IN (...)`. */
export const sqlStatusList = (statuses: readonly PaymentStatus[]): string =>
  statuses.map((s) => `'${s}'`).join(', ');

export const COLLECTED_PAYMENT_STATUSES_SQL = sqlStatusList(
  COLLECTED_PAYMENT_STATUSES,
);

export const CAPTURED_PAYMENT_STATUSES_SQL = sqlStatusList(
  CAPTURED_PAYMENT_STATUSES,
);

/**
 * Net collected value of one payment row (alias `p`): gross minus successful
 * refunds (`refunded_amount` mirrors the refund ledger), never negative.
 */
export const NET_COLLECTED_SQL = 'GREATEST(p.amount - p.refunded_amount, 0)';
