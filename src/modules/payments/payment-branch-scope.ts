import { FindOptionsWhere, In, IsNull } from 'typeorm';

import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import type { Payment } from '../../entities/Payments/Payment';

/**
 * Branch scoping for the payment-side reads — payments, refunds, transactions
 * (spec 018, R15 / FR-073a).
 *
 * A payment's branch is `COALESCE(payment.branch, appointment.branch)`: the
 * branch recorded on the payment itself, else the branch of the visit it paid.
 * That is the same rule every analytics query already uses
 * (`COLLECTED_BRANCH_SQL`), so a branch manager sees exactly the money their
 * Financial tab counts for their branch.
 *
 * Expressed as two OR-alternatives over relations (no raw SQL, no per-row
 * lookup — TypeORM adds one LEFT JOIN to the existing query):
 *   1. the payment carries a branch inside the scope; or
 *   2. the payment carries NO branch and its appointment's branch is inside it.
 * A payment with neither (hand-made, no appointment) is NOT visible to a
 * branch-restricted caller (FR-071); clinic-wide callers see it.
 *
 * `null` = tenant-wide: no narrowing at all, so every caller that is not
 * branch-restricted keeps byte-identical behaviour. An EMPTY scope (restricted
 * but assigned to no branch) matches nothing — fail closed, never widened.
 */
export function paymentBranchAlternatives(
  scope: BranchScope | undefined,
): FindOptionsWhere<Payment>[] | null {
  if (!scope || scope.branchIds === null) return null;
  const inScope = In(scope.branchIds);
  return [
    { branch: { id: inScope } },
    { branch: IsNull(), appointment: { branch: { id: inScope } } },
  ];
}

/** AND the scope into one or several (OR-ed) payment `where`s. */
export function scopePaymentWhere(
  where: FindOptionsWhere<Payment> | FindOptionsWhere<Payment>[],
  scope: BranchScope | undefined,
): FindOptionsWhere<Payment> | FindOptionsWhere<Payment>[] {
  const alternatives = paymentBranchAlternatives(scope);
  if (!alternatives) return where;
  const bases = Array.isArray(where) ? where : [where];
  return bases.flatMap((base) =>
    alternatives.map((alt) => ({ ...base, ...alt })),
  );
}

/**
 * For a row that points at a payment (`refunds.payment`, `transactions.payment`):
 * the same alternatives, nested under `payment`, merged with any `payment`
 * condition the caller already set (e.g. `{ id }` from a `paymentId` filter).
 */
export function scopeViaPayment<T extends { payment?: unknown }>(
  where: FindOptionsWhere<T>,
  scope: BranchScope | undefined,
): FindOptionsWhere<T> | FindOptionsWhere<T>[] {
  const alternatives = paymentBranchAlternatives(scope);
  if (!alternatives) return where;
  const existing = (where.payment ?? {}) as FindOptionsWhere<Payment>;
  return alternatives.map(
    (alt) =>
      ({
        ...where,
        payment: { ...existing, ...alt },
      }) as FindOptionsWhere<T>,
  );
}
