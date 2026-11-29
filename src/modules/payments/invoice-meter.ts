import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { FeatureKey } from '../subscription-billing/feature-registry';
import { USAGE_METRIC } from '../subscription-billing/usage-metric';
import type { UsageService } from '../subscription-billing/usage.service';

/**
 * The monthly invoice meter (`max_invoices`), one unit per invoice ISSUED. Both
 * functions run inside the transaction that created the invoice, so a rollback
 * gives the unit back; voiding the invoice later does not.
 *
 * Call them last in that transaction: the counter row stays locked until commit.
 */

/**
 * A clinic-initiated invoice: refused (422) once the plan allowance and any
 * prepaid credit are used up. `feature` is the capability the calling route
 * requires, so the cap never adds a feature requirement of its own; it defaults
 * to the meter's own (payments).
 */
export async function consumeInvoiceUnit(
  usage: UsageService,
  tenantId: string,
  manager: EntityManager,
  feature?: FeatureKey,
): Promise<void> {
  const admission = await usage.incrementIfWithinLimit(
    tenantId,
    USAGE_METRIC.INVOICES,
    1,
    manager,
    feature ? [feature] : undefined,
  );
  if (admission.applied) return;
  throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
    message: `Usage limit reached for ${USAGE_METRIC.INVOICES} (${admission.used}/${admission.limit})`,
    publicContext: {
      metric: USAGE_METRIC.INVOICES,
      used: admission.used,
      limit: admission.limit,
      requested: 1,
    },
  });
}

/**
 * An invoice for money that has already moved (an online capture): counted, never
 * refused. Refusing it would not stop the payment, only lose its record.
 */
export async function countCapturedInvoice(
  usage: UsageService,
  tenantId: string,
  manager: EntityManager,
): Promise<void> {
  await usage.increment(tenantId, USAGE_METRIC.INVOICES, 1, manager);
}
