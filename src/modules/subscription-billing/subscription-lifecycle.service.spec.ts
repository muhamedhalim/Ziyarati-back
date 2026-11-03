import { SubscriptionStatus } from '../../entities/enums';
import { SettingKey } from '../platform/settings.registry';
import {
  SubscriptionLifecycleService,
  WARNING_WINDOW_DAYS,
} from './subscription-lifecycle.service';
import { TRIAL_FINAL_WINDOW_DAYS } from './trial-engagement.schedule';

const DAY = 86_400_000;

/** A subscription ending `endsInDays` from now, having run for `lengthDays` in total. */
const sub = (
  id: string,
  status: SubscriptionStatus,
  lengthDays: number,
  endsInDays = 1.5,
) => {
  const endsAt = new Date(Date.now() + endsInDays * DAY);
  return {
    id,
    status,
    starts_at: new Date(endsAt.getTime() - lengthDays * DAY),
    ends_at: endsAt,
    tenant: { id: `t-${id}`, contact_email: `${id}@clinic.test` },
    plan: { name: 'Pro' },
  };
};

const build = (
  values: { enabled: boolean; paid: boolean },
  found: unknown[],
) => {
  const subscriptions = { find: jest.fn().mockResolvedValue(found) };
  const users = {
    createQueryBuilder: jest.fn(() => {
      const qb: Record<string, jest.Mock> = {};
      for (const m of ['innerJoin', 'where', 'select', 'addSelect'])
        qb[m] = jest.fn(() => qb);
      qb.getRawMany = jest.fn().mockResolvedValue([]); // no super admins: the tenant contact is the only recipient
      return qb;
    }),
  };
  const email = { sendSubscriptionNotification: jest.fn() };
  const settings = {
    getTyped: jest.fn(async (key: SettingKey) =>
      key === SettingKey.TRIAL_MESSAGES_ENABLED ? values.enabled : 4,
    ),
  };
  const billingMode = { isPaidMode: jest.fn(async () => values.paid) };
  const service = new SubscriptionLifecycleService(
    subscriptions as never,
    users as never,
    email as never,
    { record: jest.fn() } as never,
    { get: jest.fn() } as never,
    settings as never,
    billingMode as never,
  );
  const warned = () =>
    email.sendSubscriptionNotification.mock.calls.map(
      (c: [{ tenantId: string }]) => c[0].tenantId,
    );
  return { service, warned, subscriptions };
};

describe('SubscriptionLifecycleService.warnExpiringSoon — and the trial FINAL message', () => {
  const paid = sub('paid', SubscriptionStatus.ACTIVE, 30);
  const trial14 = sub('trial14', SubscriptionStatus.TRIAL, 14);
  const trial2 = sub('trial2', SubscriptionStatus.TRIAL, 2, 0.5); // too short to get a FINAL message
  const rows = [paid, trial14, trial2];

  it('shares its window with the trial FINAL message, so the two warn at the same moment', () => {
    expect(WARNING_WINDOW_DAYS).toBe(TRIAL_FINAL_WINDOW_DAYS);
  });

  it('feature OFF: every ending subscription, trials included, is warned exactly as before', async () => {
    const { service, warned } = build({ enabled: false, paid: true }, rows);
    expect(await service.warnExpiringSoon()).toBe(3);
    expect(warned().sort()).toEqual(['t-paid', 't-trial14', 't-trial2']);
  });

  it('platform in FREE mode: the engine is not active, so trials are still warned as before', async () => {
    const { service, warned } = build({ enabled: true, paid: false }, rows);
    expect(await service.warnExpiringSoon()).toBe(3);
    expect(warned()).toContain('t-trial14');
  });

  it('feature ON: the generic warning steps aside for a trial the engine will send a FINAL message for', async () => {
    const { service, warned } = build({ enabled: true, paid: true }, rows);
    expect(await service.warnExpiringSoon()).toBe(2);
    expect(warned().sort()).toEqual(['t-paid', 't-trial2']);
    expect(warned()).not.toContain('t-trial14');
  });

  it('feature ON: a trial too short for a FINAL message KEEPS the generic warning (it would otherwise get no ending notice)', async () => {
    const { service, warned } = build({ enabled: true, paid: true }, [trial2]);
    await service.warnExpiringSoon();
    expect(warned()).toEqual(['t-trial2']);
  });

  it('feature ON: paid subscriptions are never affected', async () => {
    const { service, warned } = build({ enabled: true, paid: true }, [paid]);
    expect(await service.warnExpiringSoon()).toBe(1);
    expect(warned()).toEqual(['t-paid']);
  });

  it('the query is unchanged: still ACTIVE + TRIAL inside the warning window', async () => {
    const { service, subscriptions } = build({ enabled: true, paid: true }, []);
    await service.warnExpiringSoon();
    const where = subscriptions.find.mock.calls[0][0].where;
    expect(where.status._value).toEqual([
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.TRIAL,
    ]);
  });
});
