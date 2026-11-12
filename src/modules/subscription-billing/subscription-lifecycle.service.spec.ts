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

describe('SubscriptionLifecycleService — ends at ends_at (BAO-02) and grace from ends_at (BAO-07)', () => {
  const build2 = (found: unknown[], affected = 1) => {
    const subscriptions = {
      find: jest.fn().mockResolvedValue(found),
      update: jest.fn().mockResolvedValue({ affected }),
    };
    const audit = { record: jest.fn() };
    const email = { sendSubscriptionNotification: jest.fn() };
    const users = {
      createQueryBuilder: jest.fn(() => {
        const qb: Record<string, jest.Mock> = {};
        for (const m of ['innerJoin', 'where', 'select', 'addSelect'])
          qb[m] = jest.fn(() => qb);
        qb.getRawMany = jest.fn().mockResolvedValue([]);
        return qb;
      }),
    };
    const service = new SubscriptionLifecycleService(
      subscriptions as never,
      users as never,
      email as never,
      audit as never,
      { get: jest.fn((_k: string, d?: number) => d) } as never,
      { getTyped: jest.fn().mockResolvedValue(false) } as never,
      { isPaidMode: jest.fn().mockResolvedValue(true) } as never,
    );
    return { service, subscriptions, audit, email };
  };

  const ended = (status: SubscriptionStatus, autoRenew: boolean) => ({
    id: 's1',
    status,
    auto_renew: autoRenew,
    ends_at: new Date(Date.now() - DAY),
    tenant: { id: 't1', contact_email: 'c@clinic.test' },
  });

  it('endNonRenewing selects legacy trials and auto-renew-off rows past ends_at, and only those', async () => {
    const { service, subscriptions } = build2([]);
    await service.endNonRenewing();
    const where = (subscriptions.find.mock.calls[0][0] as { where: unknown[] })
      .where as Array<Record<string, unknown>>;
    expect(where).toHaveLength(2);
    expect(where[0].status).toBe(SubscriptionStatus.TRIAL);
    expect(where[1].auto_renew).toBe(false);
    for (const w of where) {
      expect(w.ends_at).toBeDefined();
      expect(w.deleted_at).toBeDefined();
    }
  });

  it('closes a cancelled-at-period-end subscription with a conditional UPDATE, an audit row and an "ended" notice to the clinic', async () => {
    const row = ended(SubscriptionStatus.ACTIVE, false);
    const { service, subscriptions, audit, email } = build2([row]);
    await expect(service.endNonRenewing()).resolves.toBe(1);
    const [criteria, patch] = subscriptions.update.mock.calls[0];
    expect(criteria).toMatchObject({
      id: 's1',
      status: SubscriptionStatus.ACTIVE,
      auto_renew: false,
    });
    expect(patch).toEqual({ status: SubscriptionStatus.CANCELLED });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 's1', tenantId: 't1' }),
    );
    // SUB-19 + owner decision D2: the term's end is now a full lock, so the clinic
    // is told — once, to the clinic only (no platform-operator fan-out).
    expect(email.sendSubscriptionNotification).toHaveBeenCalledTimes(1);
    expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ended',
        to: 'c@clinic.test',
        tenantId: 't1',
        idempotencyKey: `subscription:s1:ended:${row.ends_at.toISOString()}:c@clinic.test`,
      }),
    );
  });

  it('sends the "ended" notice to the clinic ONLY — never to the super admins', async () => {
    const { service, email } = build2([ended(SubscriptionStatus.ACTIVE, false)]);
    // build2 has no operators; prove the operator query is not even issued.
    const usersCall = jest.spyOn(
      (service as unknown as { users: { createQueryBuilder: jest.Mock } }).users,
      'createQueryBuilder',
    );
    await service.endNonRenewing();
    expect(usersCall).not.toHaveBeenCalled();
    expect(email.sendSubscriptionNotification).toHaveBeenCalledTimes(1);
  });

  it('a legacy TRIAL row that ends sends no "ended" notice (the trial engine owns its notices)', async () => {
    const { service, email } = build2([ended(SubscriptionStatus.TRIAL, true)]);
    await service.endNonRenewing();
    expect(email.sendSubscriptionNotification).not.toHaveBeenCalled();
  });

  it('a row that changed since it was read sends no notice', async () => {
    const { service, email } = build2(
      [ended(SubscriptionStatus.ACTIVE, false)],
      0,
    );
    await service.endNonRenewing();
    expect(email.sendSubscriptionNotification).not.toHaveBeenCalled();
  });

  it('closes a legacy TRIAL row without requiring the auto-renew flag', async () => {
    const { service, subscriptions } = build2([
      ended(SubscriptionStatus.TRIAL, true),
    ]);
    await service.endNonRenewing();
    const [criteria] = subscriptions.update.mock.calls[0];
    expect(criteria.status).toBe(SubscriptionStatus.TRIAL);
    expect(criteria).not.toHaveProperty('auto_renew');
  });

  it('writes and audits nothing when a reactivation changed the row since it was read', async () => {
    const { service, audit } = build2(
      [ended(SubscriptionStatus.ACTIVE, false)],
      0,
    );
    await expect(service.endNonRenewing()).resolves.toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('transitionToGrace only gives an AUTO-RENEWING ACTIVE row a grace window', async () => {
    const { service, subscriptions } = build2([]);
    await service.transitionToGrace();
    const { where } = subscriptions.find.mock.calls[0][0];
    expect(where.status).toBe(SubscriptionStatus.ACTIVE);
    expect(where.auto_renew).toBe(true);
  });

  it('entering grace tells the clinic the window ends at ends_at + grace, not at the sweep clock + grace', async () => {
    const endsAt = new Date(Date.now() - 3 * DAY);
    const { service, email } = build2([
      {
        id: 's1',
        status: SubscriptionStatus.ACTIVE,
        auto_renew: true,
        ends_at: endsAt,
        tenant: { id: 't1', contact_email: 'c@clinic.test' },
        plan: { name: 'Pro' },
      },
    ]);
    await service.transitionToGrace();
    const sent = email.sendSubscriptionNotification.mock.calls[0][0] as {
      graceEndsAt: string;
    };
    expect(new Date(sent.graceEndsAt).getTime()).toBe(
      endsAt.getTime() + 14 * DAY,
    );
  });

  // SUB-19: the entered-grace key used the sweep's clock, so the same transition
  // could never dedupe. It is now the term that ended — stable, and still new for
  // the next renewal-and-lapse cycle.
  it('the entered-grace idempotency key is stable: it names the term that ended, not the sweep clock', async () => {
    const endsAt = new Date(Date.now() - DAY);
    const row = {
      id: 's1',
      status: SubscriptionStatus.ACTIVE,
      auto_renew: true,
      ends_at: endsAt,
      tenant: { id: 't1', contact_email: 'c@clinic.test' },
      plan: { name: 'Pro' },
    };
    const first = build2([row]);
    await first.service.transitionToGrace();
    const second = build2([row]);
    await new Promise((r) => setTimeout(r, 5)); // a different "now"
    await second.service.transitionToGrace();

    const key = (e: ReturnType<typeof build2>['email']) =>
      (e.sendSubscriptionNotification.mock.calls[0][0] as { idempotencyKey: string })
        .idempotencyKey;
    expect(key(first.email)).toBe(key(second.email));
    expect(key(first.email)).toBe(
      `subscription:s1:entered-grace:${endsAt.toISOString()}:c@clinic.test`,
    );
  });

  it('transitionGraceExpired tells the clinic it is now locked (and only the clinic)', async () => {
    const endsAt = new Date(Date.now() - 20 * DAY);
    const { service, email, subscriptions } = build2([
      {
        id: 's1',
        status: SubscriptionStatus.PAST_DUE,
        ends_at: endsAt,
        grace_started_at: endsAt,
        tenant: { id: 't1', contact_email: 'c@clinic.test' },
      },
    ]);
    await expect(service.transitionGraceExpired()).resolves.toBe(1);
    expect(subscriptions.update).toHaveBeenCalledTimes(1);
    expect(email.sendSubscriptionNotification).toHaveBeenCalledTimes(1);
    const sent = email.sendSubscriptionNotification.mock.calls[0][0] as {
      event: string;
      graceEndsAt: string;
      idempotencyKey: string;
    };
    expect(sent.event).toBe('grace_expired');
    expect(new Date(sent.graceEndsAt).getTime()).toBe(endsAt.getTime() + 14 * DAY);
    expect(sent.idempotencyKey).toBe(
      `subscription:s1:grace-expired:${endsAt.toISOString()}:c@clinic.test`,
    );
  });

  it('transitionGraceExpired sends nothing when a payment settled since the read', async () => {
    const endsAt = new Date(Date.now() - 20 * DAY);
    const { service, email } = build2(
      [
        {
          id: 's1',
          status: SubscriptionStatus.PAST_DUE,
          ends_at: endsAt,
          grace_started_at: endsAt,
          tenant: { id: 't1', contact_email: 'c@clinic.test' },
        },
      ],
      0,
    );
    await expect(service.transitionGraceExpired()).resolves.toBe(0);
    expect(email.sendSubscriptionNotification).not.toHaveBeenCalled();
  });

  it('transitionGraceExpired counts the window from ends_at', async () => {
    const { service, subscriptions } = build2([]);
    await service.transitionGraceExpired();
    const { where } = subscriptions.find.mock.calls[0][0];
    expect(where.status).toBe(SubscriptionStatus.PAST_DUE);
    expect(where).toHaveProperty('ends_at');
    expect(where).not.toHaveProperty('grace_started_at');
  });

  it('runSweeps ends the non-renewing rows FIRST and reports the count', async () => {
    const { service, subscriptions } = build2([]);
    const out = await service.runSweeps();
    expect(out.ended).toBe(0);
    const firstWhere = subscriptions.find.mock.calls[0][0].where;
    expect(Array.isArray(firstWhere)).toBe(true);
  });
});
