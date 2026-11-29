import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';

/**
 * Whether a clinic may pick this plan on its own, given it is already active and
 * not custom: a paid plan, or a price-0 plan a super admin explicitly marked as
 * the public free tier.
 */
export function isSelfSubscribablePlan(
  plan: Pick<SubscriptionPlan, 'price' | 'is_public_free_tier'>,
): boolean {
  return Number(plan.price) > 0 || plan.is_public_free_tier === true;
}
