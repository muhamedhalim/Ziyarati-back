import { TenantTrialService } from './tenant-trial.service';

describe('TenantTrialService.claimWelcomeOnApproval — the D4 welcome, on the approval transaction', () => {
  const WINDOW = {
    trial_started_at: new Date('2026-06-01T08:00:00.000Z'),
    trial_ends_at: new Date('2026-06-15T08:00:00.000Z'),
  };
  const build = (
    cfg: { enabled: boolean; paid: boolean },
    withBillingMode = true,
  ) => {
    const dataSource = { query: jest.fn().mockResolvedValue([]) };
    const settings = { getTyped: jest.fn(async () => cfg.enabled) };
    const billingMode = { isPaidMode: jest.fn(async () => cfg.paid) };
    const manager = {
      query: jest.fn(),
      create: jest.fn((_e: unknown, v: unknown) => v),
      save: jest.fn(async (v: unknown) => v),
    };
    const svc = new TenantTrialService(
      dataSource as never,
      settings as never,
      (withBillingMode ? billingMode : undefined) as never,
    );
    return { svc, manager };
  };

  it('writes the ledger row AND its outbox job on the manager it is given, once', async () => {
    const { svc, manager } = build({ enabled: true, paid: true });
    manager.query
      .mockResolvedValueOnce([WINDOW]) // the clinic's window
      .mockResolvedValueOnce([{ id: 'msg-1' }]); // the ledger insert wins

    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(true);

    const [sql, params] = manager.query.mock.calls[1];
    expect(sql).toContain('INSERT INTO trial_engagement_messages');
    expect(sql).toContain('WHERE subscription_id IS NULL DO NOTHING');
    expect(params.slice(0, 3)).toEqual(['t1', 'WELCOME', 0]);
    expect(params[3]).toEqual(WINDOW.trial_started_at); // due at the very start
    expect(params[4]).toEqual(WINDOW.trial_ends_at);
    expect(params[5]).toBe('PENDING');
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        job_name: 'platform.trialMessage',
        dedupe_key: 'trial-msg-msg-1',
        payload: { messageId: 'msg-1' },
      }),
    );
  });

  it('does nothing when messaging is switched off', async () => {
    const { svc, manager } = build({ enabled: false, paid: true });
    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(false);
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('does nothing in FREE mode — a countdown there would be misleading (and production is FREE today)', async () => {
    const { svc, manager } = build({ enabled: true, paid: false });
    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(false);
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('does nothing without a billing-mode service (a caller that never claims welcomes)', async () => {
    const { svc, manager } = build({ enabled: true, paid: true }, false);
    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(false);
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('does nothing for a clinic that has no window', async () => {
    const { svc, manager } = build({ enabled: true, paid: true });
    manager.query.mockResolvedValueOnce([]);
    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(false);
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('is a no-op (no outbox row) when the sweep claimed the welcome first', async () => {
    const { svc, manager } = build({ enabled: true, paid: true });
    manager.query.mockResolvedValueOnce([WINDOW]).mockResolvedValueOnce([]); // conflict
    await expect(
      svc.claimWelcomeOnApproval(manager as never, 't1'),
    ).resolves.toBe(false);
    expect(manager.save).not.toHaveBeenCalled();
  });
});
