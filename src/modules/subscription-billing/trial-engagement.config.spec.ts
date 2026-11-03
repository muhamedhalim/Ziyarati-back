import { SettingKey } from '../platform/settings.registry';
import { resolveTrialEngagementConfig } from './trial-engagement.config';

const build = (values: {
  enabled?: unknown;
  interval?: unknown;
  paid?: boolean;
}) => {
  const settings = {
    getTyped: jest.fn(async (key: SettingKey) =>
      key === SettingKey.TRIAL_MESSAGES_ENABLED
        ? values.enabled
        : values.interval,
    ) as unknown as jest.Mock & (<T>(key: SettingKey) => Promise<T>),
  };
  const billingMode = { isPaidMode: jest.fn(async () => values.paid ?? true) };
  return { settings, billingMode };
};

describe('resolveTrialEngagementConfig — the single answer to "is trial messaging live?"', () => {
  it.each<[unknown, boolean, boolean]>([
    [true, true, true],
    [true, false, false], // free mode: no countdown to an unenforced end
    [false, true, false], // switched off
    [false, false, false],
  ])('enabled=%p paid=%p → active=%p', async (enabled, paid, active) => {
    const { settings, billingMode } = build({ enabled, interval: 4, paid });
    const cfg = await resolveTrialEngagementConfig(settings, billingMode);
    expect(cfg).toMatchObject({
      enabled: enabled === true,
      paidMode: paid,
      active,
    });
  });

  it('only a real boolean true enables it — a stray truthy value does not', async () => {
    for (const enabled of ['true', 1, {}, 'yes']) {
      const { settings, billingMode } = build({ enabled, interval: 4 });
      expect(
        (await resolveTrialEngagementConfig(settings, billingMode)).active,
      ).toBe(false);
    }
  });

  it('passes the interval through the schedule module’s normaliser', async () => {
    const read = async (interval: unknown) => {
      const { settings, billingMode } = build({ enabled: true, interval });
      return (await resolveTrialEngagementConfig(settings, billingMode))
        .followUpIntervalDays;
    };
    expect(await read(7)).toBe(7);
    expect(await read(1)).toBe(2); // below the registry minimum
    expect(await read(99)).toBe(14); // above the maximum
    expect(await read('x')).toBe(4); // garbage → default
  });

  it('reads the two settings and the billing mode', async () => {
    const { settings, billingMode } = build({ enabled: true, interval: 4 });
    await resolveTrialEngagementConfig(settings, billingMode);
    expect(settings.getTyped).toHaveBeenCalledWith(
      SettingKey.TRIAL_MESSAGES_ENABLED,
    );
    expect(settings.getTyped).toHaveBeenCalledWith(
      SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS,
    );
    expect(billingMode.isPaidMode).toHaveBeenCalledTimes(1);
  });
});
