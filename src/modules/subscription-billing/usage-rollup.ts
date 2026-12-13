/**
 * Platform roll-ups of the monthly meters, counted ONCE per clinic and month (subscription audit
 * 2026-11-11, SUB-12 follow-up).
 *
 * SUB-12 closed the "cancel and re-subscribe to reset the quota" hole by seeding a NEW subscription's
 * `subscription_usage` row with what the clinic's EARLIER subscriptions had already used that month
 * (see `UsageService.insertUsageRow`). So within one month the rows form a chain: subscription A used
 * 100; B was seeded with A's 100 and then used 20 more, so B reads 120 - which already CONTAINS A.
 *
 * `SUM(...)` over all rows of the month therefore counts A twice (100 + 120 = 220 instead of 120). A
 * clinic's real total is:
 *   - the largest figure in its subscription chain (the newest row carries the earlier ones; a row
 *     only ever starts from the earlier total and grows), PLUS
 *   - its subscription-less row: usage recorded while the clinic had no plan (its trial, a
 *     super-admin grant). That one is NOT carried into a plan - it is settled by the activation quote
 *     - so it genuinely adds.
 *
 * Use {@link monthlyUsagePerClinic} wherever a platform total or ranking is taken over
 * `subscription_usage`. Per-subscription figures (a clinic's own breakdown, a plan-utilisation join on
 * ONE subscription id) are already correct and must not use it.
 */
import { GUEST_DISCOVERY_TENANT_SLUG } from '../../common/tenancy/system-tenants';

export const METERED_USAGE_COLUMNS = [
  'ai_tokens_used',
  'whatsapp_messages_used',
  'appointments_used',
  'campaigns_used',
  'invoices_used',
] as const;

export type MeteredUsageColumn = (typeof METERED_USAGE_COLUMNS)[number];

/**
 * A derived table with one row per clinic for the month, with the meter columns resolved as
 * above. `periodParam` is a SQL parameter placeholder such as `$1` (never a spliced value).
 */
export function monthlyUsagePerClinic(periodParam: string): string {
  const columns = METERED_USAGE_COLUMNS.map(
    (c) =>
      `COALESCE(MAX("${c}") FILTER (WHERE "subscription_id" IS NOT NULL), 0)
         + COALESCE(SUM("${c}") FILTER (WHERE "subscription_id" IS NULL), 0) AS "${c}"`,
  ).join(',\n           ');
  // (`subscription_usage.tenant_id` is varchar, `tenants.id` uuid: compared as text.)
  // System tenants are not clinics. The guest-discovery tenant carries the public
  // booking assistant's AI meter, which ZiyaraTech pays for, so counting it here
  // put platform usage into "total clinic AI tokens".
  return `(SELECT "tenant_id",
           ${columns}
      FROM "subscription_usage"
     WHERE "period_month" = ${periodParam}
       AND "tenant_id" NOT IN (SELECT "id"::text FROM "tenants" WHERE "slug" = '${GUEST_DISCOVERY_TENANT_SLUG}')
     GROUP BY "tenant_id")`;
}
