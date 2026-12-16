import type { EntityManager } from 'typeorm';

import { SettingKey } from './settings.registry';
import type { SystemSettingService } from './system-setting.service';

/**
 * THE platform's own money currency (owner decision D6, 2026-12-16): what the
 * platform bills clinics in (subscriptions, add-ons, billing upgrades) and
 * what platform-side targets and commissions use. Its one source is the
 * `billing.default_currency` system setting.
 *
 * It is NOT a clinic's currency. A clinic charges its patients in its own
 * currency (`tenant_settings.currency`, read through `clinicCurrencyOrDefault`
 * in `tenant/tenant-locale.defaults.ts`); neither value is ever derived from,
 * or defaulted to, the other. `platform-currency.invariant.spec.ts` keeps the
 * two apart.
 */
export async function platformBillingCurrency(
  settings: Pick<SystemSettingService, 'getTyped'>,
  manager?: EntityManager,
): Promise<string> {
  const value = await settings.getTyped<string>(
    SettingKey.DEFAULT_CURRENCY,
    manager,
  );
  return String(value).trim().toUpperCase();
}
