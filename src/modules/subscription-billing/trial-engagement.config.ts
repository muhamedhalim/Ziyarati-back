import { SettingKey } from '../platform/settings.registry';
import type { SystemSettingService } from '../platform/system-setting.service';
import type { BillingModeService } from './billing-mode.service';
import { normalizeFollowUpIntervalDays } from './trial-engagement.schedule';

export interface TrialEngagementConfig {
  /** `billing.trial_messages_enabled` — the super admin's master switch. */
  enabled: boolean;
  /** Free-trial messaging only makes sense where subscriptions are enforced. */
  paidMode: boolean;
  /** The switch is on AND the platform is in paid mode — the one answer every caller acts on. */
  active: boolean;
  followUpIntervalDays: number;
}

/**
 * The ONE place that decides whether trial messaging is live and how it is
 * configured. The sweep, the deliverer's staleness check and the lifecycle
 * service's generic expiring-soon warning (which steps aside for trials only
 * while this is `active`) all call it, so they cannot disagree about whether
 * the engine owns a trial's messages.
 *
 * Paid mode is part of "active" because in free mode (Mode A) nobody's access
 * is limited by a subscription, so a countdown to its end would be misleading
 * — and the trial-start endpoint refuses `startTrial` there for the same reason.
 */
export async function resolveTrialEngagementConfig(
  settings: Pick<SystemSettingService, 'getTyped'>,
  billingMode: Pick<BillingModeService, 'isPaidMode'>,
): Promise<TrialEngagementConfig> {
  const [enabled, interval, paidMode] = await Promise.all([
    settings.getTyped<boolean>(SettingKey.TRIAL_MESSAGES_ENABLED),
    settings.getTyped<number>(SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS),
    billingMode.isPaidMode(),
  ]);
  return {
    enabled: enabled === true,
    paidMode,
    active: enabled === true && paidMode,
    followUpIntervalDays: normalizeFollowUpIntervalDays(interval),
  };
}
