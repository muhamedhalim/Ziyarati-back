import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { OnlinePaymentCapabilityService } from '../payments/online-payment-capability.service';

/**
 * `GET/PATCH /tenants/me/settings` — the stored row plus what is actually IN
 * EFFECT (settings audit 2026-12-11, T-02/T-07). Read-only, computed on every
 * call, never stored: a saved choice that cannot take effect must be visible
 * to the owner instead of silently doing nothing.
 *
 *  - `online_payment_available` / `online_payment_unavailable_reason` — the
 *    booking's own answer (`OnlinePaymentCapabilityService`). With "payment
 *    required" on but this false, bookings are confirmed as pay-at-the-clinic.
 *  - `ai_schedule_applies` — whether any active branch has working hours. The
 *    WhatsApp AI schedule (`ai_schedule_mode`) has nothing to judge without
 *    them and behaves as ALWAYS (`WhatsappAiPolicyService`).
 */
export type TenantSettingsView = TenantSetting & {
  online_payment_available: boolean;
  online_payment_unavailable_reason: string | null;
  ai_schedule_applies: boolean;
};

@Injectable()
export class TenantSettingsViewService {
  constructor(
    private readonly onlinePayments: OnlinePaymentCapabilityService,
    private readonly dataSource: DataSource,
  ) {}

  async view(
    tenantId: string,
    settings: TenantSetting,
  ): Promise<TenantSettingsView> {
    const [capability, hours] = await Promise.all([
      this.onlinePayments.resolve(tenantId),
      this.dataSource.query(
        `SELECT EXISTS (
           SELECT 1 FROM working_hours wh
             JOIN branches b ON b.id = wh."branchId"
            WHERE wh."tenantId" = $1 AND b."tenantId" = $1
              AND b.is_active = true AND b.deleted_at IS NULL
         ) AS configured`,
        [tenantId],
      ) as Promise<Array<{ configured: boolean }>>,
    ]);
    return {
      ...settings,
      online_payment_available: capability.available,
      online_payment_unavailable_reason: capability.reason ?? null,
      ai_schedule_applies: hours[0]?.configured === true,
    };
  }
}
