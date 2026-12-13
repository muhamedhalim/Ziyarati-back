import { WhatsappAccountUpdateService } from './whatsapp-account-update.service';

describe('WhatsappAccountUpdateService (account_update webhook)', () => {
  const T = 1_780_000_000;
  let accounts: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let qb: Record<string, jest.Mock>;
  let service: WhatsappAccountUpdateService;

  beforeEach(() => {
    qb = {
      update: jest.fn(),
      set: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      setParameter: jest.fn(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    for (const k of ['update', 'set', 'where', 'andWhere', 'setParameter'])
      qb[k].mockReturnValue(qb);
    accounts = {
      find: jest.fn().mockResolvedValue([{ id: 'acc-1' }]),
      createQueryBuilder: jest.fn(() => qb),
    };
    service = new WhatsappAccountUpdateService(accounts as never);
  });

  const apply = (event: string, value: Record<string, unknown>) =>
    service.apply('t1', { wabaId: 'waba-1', eventTime: T, event, value });

  it('ACCOUNT_RESTRICTION stores each restriction with its expiry and remediation', async () => {
    await expect(
      apply('ACCOUNT_RESTRICTION', {
        restriction_info: [
          {
            restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING',
            expiration: T + 3600,
            remediation: 'Review the policy',
          },
          { restriction_type: 'RESTRICTED_ADD_PHONE_NUMBER_ACTION' },
        ],
      }),
    ).resolves.toEqual({ applied: true, rows: 1 });
    expect(qb.set).toHaveBeenCalledWith({
      meta_restrictions: [
        {
          type: 'RESTRICTED_BIZ_INITIATED_MESSAGING',
          expiresAt: new Date((T + 3600) * 1000).toISOString(),
          remediation: 'Review the policy',
        },
        { type: 'RESTRICTED_ADD_PHONE_NUMBER_ACTION', expiresAt: null },
      ],
      meta_restriction_event_at: new Date(T * 1000),
      // Display clock: only ever moved forward, in SQL.
      meta_account_event_at: expect.any(Function),
    });
    expect(qb.setParameter).toHaveBeenCalledWith('at', new Date(T * 1000));
  });

  it('an empty restriction list is Meta lifting them all', async () => {
    await apply('ACCOUNT_RESTRICTION', { restriction_info: [] });
    expect(qb.set).toHaveBeenCalledWith(
      expect.objectContaining({ meta_restrictions: [] }),
    );
  });

  it('ACCOUNT_VIOLATION and DISABLED_UPDATE store the violation and the ban state', async () => {
    await apply('ACCOUNT_VIOLATION', {
      violation_info: { violation_type: 'SCAM' },
    });
    expect(qb.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ meta_violation_type: 'SCAM' }),
    );
    await apply('DISABLED_UPDATE', {
      ban_info: {
        waba_ban_state: 'SCHEDULE_FOR_DISABLE',
        waba_ban_date: 'April 17, 2027',
      },
    });
    expect(qb.set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        meta_ban_state: 'SCHEDULE_FOR_DISABLE',
        meta_ban_date: 'April 17, 2027',
      }),
    );
  });

  it('only the resolved tenant’s live accounts on that WABA are written, never newer state', async () => {
    await apply('ACCOUNT_VIOLATION', {
      violation_info: { violation_type: 'SPAM' },
    });
    expect(accounts.find.mock.calls[0][0].where).toMatchObject({
      tenant: { id: 't1' },
      waba_id: 'waba-1',
    });
    expect(qb.where).toHaveBeenCalledWith('id IN (:...ids)', {
      ids: ['acc-1'],
    });
    expect(String(qb.andWhere.mock.calls[0][0])).toContain(
      'meta_violation_event_at',
    );
  });

  it.each([
    [
      'ACCOUNT_RESTRICTION',
      { restriction_info: [] },
      'meta_restriction_event_at',
    ],
    [
      'ACCOUNT_VIOLATION',
      { violation_info: { violation_type: 'X' } },
      'meta_violation_event_at',
    ],
    [
      'DISABLED_UPDATE',
      { ban_info: { waba_ban_state: 'DISABLE' } },
      'meta_ban_event_at',
    ],
  ])(
    '%s is ordered on its own clock only (%s), never on another kind’s',
    async (event, value, clock) => {
      await apply(event, value);
      const guard = String(qb.andWhere.mock.calls[0][0]);
      expect(guard).toContain(clock);
      for (const other of [
        'meta_restriction_event_at',
        'meta_violation_event_at',
        'meta_ban_event_at',
        'meta_account_event_at',
      ].filter((c) => c !== clock)) {
        expect(guard).not.toContain(other);
      }
      expect(qb.set.mock.calls[0][0]).toHaveProperty(clock, new Date(T * 1000));
    },
  );

  it('a stale (older) event is not applied', async () => {
    qb.execute.mockResolvedValueOnce({ affected: 0 });
    await expect(
      apply('ACCOUNT_VIOLATION', { violation_info: { violation_type: 'X' } }),
    ).resolves.toEqual({ applied: false, reason: 'stale' });
  });

  it.each(['PARTNER_ADDED', 'VERIFIED_ACCOUNT', undefined])(
    'ignores %s (nothing this platform shows)',
    async (event) => {
      await expect(
        service.apply('t1', {
          wabaId: 'waba-1',
          eventTime: T,
          event,
          value: {},
        }),
      ).resolves.toEqual({ applied: false, reason: 'ignored' });
      expect(qb.execute).not.toHaveBeenCalled();
    },
  );

  it('an event for a WABA the tenant has no live account on changes nothing', async () => {
    accounts.find.mockResolvedValueOnce([]);
    await expect(
      apply('ACCOUNT_VIOLATION', { violation_info: { violation_type: 'X' } }),
    ).resolves.toEqual({ applied: false, reason: 'unknown-waba' });
  });
});
