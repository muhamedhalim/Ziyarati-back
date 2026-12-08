import { TenantApprovalStatus } from '../../entities/enums';
import {
  noTrialForfeitingSubscriptionSql,
  normalizeTrialDays,
  TenantTrialService,
} from './tenant-trial.service';

/**
 * Unit rules of the clinic-level trial window. What these CANNOT prove — that
 * the SQL really never moves a window and expires at the exact instant — is
 * proven against real Postgres in `test/tenant-trial-billing-mode.e2e-spec.ts`.
 */
describe('TenantTrialService', () => {
  const build = (days: unknown = 14) => {
    const dataSource = { query: jest.fn().mockResolvedValue([]) };
    const settings = { getTyped: jest.fn().mockResolvedValue(days) };
    const svc = new TenantTrialService(dataSource as never, settings as never);
    const manager = { query: jest.fn().mockResolvedValue([]) };
    return { svc, dataSource, settings, manager };
  };

  describe('normalizeTrialDays', () => {
    it.each([
      [14, 14],
      [1, 1],
      [365, 365],
      [0, 1],
      [-3, 1],
      [400, 365],
      [7.6, 8],
      ['14', 14], // not a number → default
      [null, 14],
      [undefined, 14],
      [Number.NaN, 14],
    ])('%p → %p', (raw, expected) => {
      expect(normalizeTrialDays(raw)).toBe(expected);
    });
  });

  describe('recordEndedTrials (T2.7)', () => {
    it('inserts one ended row per ended window, skipping windows already recorded', async () => {
      const { svc, dataSource } = build(14);
      dataSource.query.mockResolvedValueOnce([[{ id: 'a' }, { id: 'b' }], 2]);
      await expect(svc.recordEndedTrials(500)).resolves.toBe(2);
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(params).toEqual(['tenant.trial.ended', 500]);
      expect(sql).toMatch(/"trial_ends_at" <= clock_timestamp\(\)/);
      expect(sql).toMatch(
        /NOT EXISTS[\s\S]*"audit_logs"[\s\S]*a\."action" = \$1/,
      );
      // Keyed on the window's end, so a reopened (extended) trial that ends
      // again is recorded again.
      expect(sql).toMatch(
        /\(a\."new_values"->>'trialEndsAt'\)::timestamptz = t\."trial_ends_at"/,
      );
    });

    it('drains a backlog page by page and stops on a short page', async () => {
      const { svc, dataSource } = build(14);
      dataSource.query
        .mockResolvedValueOnce([[{ id: '1' }, { id: '2' }], 2])
        .mockResolvedValueOnce([[{ id: '3' }], 1]);
      await expect(svc.recordEndedTrials(2)).resolves.toBe(3);
      expect(dataSource.query).toHaveBeenCalledTimes(2);
    });

    it('writes nothing when no trial has ended', async () => {
      const { svc, dataSource } = build(14);
      await expect(svc.recordEndedTrials()).resolves.toBe(0);
      expect(dataSource.query).toHaveBeenCalledTimes(1);
    });

    it('is bounded per run', async () => {
      const { svc, dataSource } = build(14);
      dataSource.query.mockResolvedValue([[{ id: 'x' }], 1]);
      await svc.recordEndedTrials(1, 3);
      expect(dataSource.query).toHaveBeenCalledTimes(3);
    });
  });

  describe('startOnFirstApproval', () => {
    const PENDING = TenantApprovalStatus.PENDING_VERIFICATION;

    it('stamps on the approval transaction, once, only without subscription history', async () => {
      const { svc, manager, dataSource } = build(14);
      // postgres UPDATE … RETURNING → [rows, affected]
      manager.query.mockResolvedValueOnce([
        [
          {
            id: 't1',
            trial_started_at: new Date('2026-11-01T00:00:00Z'),
            trial_ends_at: new Date('2026-11-15T00:00:00Z'),
          },
        ],
        1,
      ]);
      await expect(
        svc.startOnFirstApproval(manager as never, 't1', PENDING),
      ).resolves.toBe(true);
      // The window write, then its audit row in the SAME transaction (T2.7).
      expect(manager.query).toHaveBeenCalledTimes(2);
      const [sql, params] = manager.query.mock.calls[0];
      expect(params).toEqual(['t1', 14]);
      // Written once, from one database clock — never re-stamped.
      expect(sql).toMatch(/"trial_started_at" IS NULL/);
      expect(sql).toMatch(/"trial_started_at" = now\(\)/);
      // Any subscription row (a plan trial or purchase while pending) → none.
      expect(sql).toMatch(/NOT EXISTS \([\s\S]*"subscriptions"/);
      // Exact days × 24h — never `days =>`, which follows DST in the session TZ.
      expect(sql).toMatch(
        /now\(\) \+ make_interval\(hours => \$2::int \* 24\)/,
      );
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('audits the start inside the approval transaction with dates only (T2.7)', async () => {
      const { svc, manager } = build(14);
      manager.query.mockResolvedValueOnce([
        [
          {
            id: 't1',
            trial_started_at: new Date('2026-11-01T00:00:00Z'),
            trial_ends_at: new Date('2026-11-15T00:00:00Z'),
          },
        ],
        1,
      ]);
      await svc.startOnFirstApproval(manager as never, 't1', PENDING);
      const [sql, params] = manager.query.mock.calls[1];
      expect(sql).toMatch(/INSERT INTO "audit_logs"/);
      expect(params[0]).toBe('tenant.trial.started');
      expect(params[1]).toBe('t1');
      expect(Object.keys(JSON.parse(params[2])).sort()).toEqual([
        'days',
        'trialEndsAt',
        'trialStartedAt',
      ]);
    });

    it('writes no audit row when no window was written', async () => {
      const { svc, manager } = build(14);
      manager.query.mockResolvedValueOnce([[], 0]);
      await svc.startOnFirstApproval(manager as never, 't1', PENDING);
      expect(manager.query).toHaveBeenCalledTimes(1);
    });

    it('an unpaid, abandoned checkout does not forfeit the trial (BAO-04)', async () => {
      const { svc, manager } = build(14);
      await svc.startOnFirstApproval(manager as never, 't1', PENDING);
      const [sql] = manager.query.mock.calls[0];
      // Still any row counts EXCEPT one that never became a trial or paid access…
      expect(sql).toContain(`s."status" IN ('PENDING_PAYMENT', 'CANCELLED')`);
      // …and "never paid" means no captured money: PAID or REFUNDED.
      expect(sql).toContain(`i."status" IN ('PAID', 'REFUNDED')`);
      expect(sql).toContain(noTrialForfeitingSubscriptionSql('$1'));
    });

    it('reports false when the row already had a window (nothing written)', async () => {
      const { svc, manager } = build(14);
      manager.query.mockResolvedValueOnce([[], 0]);
      await expect(
        svc.startOnFirstApproval(manager as never, 't1', PENDING),
      ).resolves.toBe(false);
    });

    it.each([
      TenantApprovalStatus.PENDING_VERIFICATION,
      TenantApprovalStatus.PENDING_APPROVAL,
      TenantApprovalStatus.REJECTED,
    ])('a first approval (from %s) starts the trial', async (from) => {
      const { svc, manager } = build(14);
      await svc.startOnFirstApproval(manager as never, 't1', from);
      expect(manager.query).toHaveBeenCalledTimes(1);
    });

    it.each([TenantApprovalStatus.SUSPENDED, TenantApprovalStatus.APPROVED])(
      'a re-approval (from %s) never starts another one',
      async (from) => {
        const { svc, manager, settings } = build(14);
        await expect(
          svc.startOnFirstApproval(manager as never, 't1', from),
        ).resolves.toBe(false);
        expect(manager.query).not.toHaveBeenCalled();
        expect(settings.getTyped).not.toHaveBeenCalled();
      },
    );

    it('never consults the billing mode: FREE and PAID clinics get the same automatic trial', async () => {
      const { svc, manager, settings } = build(14);
      await svc.startOnFirstApproval(manager as never, 't1', PENDING);
      expect(settings.getTyped).toHaveBeenCalledWith(
        'billing.trial_duration_days',
      );
      expect(manager.query.mock.calls[0][0]).not.toMatch(/billing\.mode/);
    });

    it('uses the configured duration, clamped to the registry bounds', async () => {
      const { svc, manager } = build(999);
      await svc.startOnFirstApproval(manager as never, 't1', PENDING);
      expect(manager.query.mock.calls[0][1]).toEqual(['t1', 365]);
    });
  });

  it('awaitsFirstApproval: no window and a never-approved state', async () => {
    const { svc, dataSource } = build();
    dataSource.query.mockResolvedValueOnce([{ '?column?': 1 }]);
    await expect(svc.awaitsFirstApproval('t1')).resolves.toBe(true);
    await expect(svc.awaitsFirstApproval('t1')).resolves.toBe(false);
    const [sql, params] = dataSource.query.mock.calls[0];
    expect(sql).toMatch(/"trial_started_at" IS NULL/);
    expect(params).toEqual([
      't1',
      [
        TenantApprovalStatus.PENDING_VERIFICATION,
        TenantApprovalStatus.PENDING_APPROVAL,
        TenantApprovalStatus.REJECTED,
      ],
    ]);
  });

  describe('getAccessState (clinic standing + trial in ONE read)', () => {
    it('reads one live clinic row, on the database clock', async () => {
      const { svc, dataSource } = build();
      await svc.getAccessState('t1');
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(params).toEqual(['t1']);
      expect(sql).toContain('"id" = $1');
      expect(sql).toContain('"deleted_at" IS NULL');
      expect(sql).toContain('"trial_ends_at" > clock_timestamp()');
    });

    it('maps standing and a running window', async () => {
      const { svc, dataSource } = build();
      const startedAt = new Date('2026-11-01T00:00:00Z');
      const endsAt = new Date('2026-11-15T00:00:00Z');
      dataSource.query.mockResolvedValueOnce([
        {
          approval_status: 'APPROVED',
          is_active: true,
          trial_started_at: startedAt,
          trial_ends_at: endsAt,
          trial_running: true,
        },
      ]);
      await expect(svc.getAccessState('t1')).resolves.toEqual({
        exists: true,
        approvalStatus: 'APPROVED',
        isActive: true,
        trial: { startedAt, endsAt },
      });
    });

    it('reports a spent window as no trial, and a suspended clinic as inactive', async () => {
      const { svc, dataSource } = build();
      dataSource.query.mockResolvedValueOnce([
        {
          approval_status: 'SUSPENDED',
          is_active: false,
          trial_started_at: new Date('2026-10-01T00:00:00Z'),
          trial_ends_at: new Date('2026-10-15T00:00:00Z'),
          trial_running: false,
        },
      ]);
      await expect(svc.getAccessState('t1')).resolves.toEqual({
        exists: true,
        approvalStatus: 'SUSPENDED',
        isActive: false,
        trial: null,
      });
    });

    it('flags the Guest Discovery system tenant by its reserved slug, and never a clinic', async () => {
      const { svc, dataSource } = build();
      const row = {
        approval_status: 'APPROVED',
        is_active: true,
        trial_started_at: null,
        trial_ends_at: null,
        trial_running: false,
      };
      dataSource.query.mockResolvedValueOnce([
        { ...row, slug: '__guest_discovery__' },
      ]);
      await expect(svc.getAccessState('sys')).resolves.toMatchObject({
        exists: true,
        systemTenant: true,
      });
      expect(dataSource.query.mock.calls[0][0]).toContain('"slug"');

      dataSource.query.mockResolvedValueOnce([{ ...row, slug: 'guest-discovery' }]);
      const clinic = await svc.getAccessState('clinic');
      expect(clinic).not.toHaveProperty('systemTenant');
    });

    it('reports a missing or soft-deleted clinic as not existing (the caller fails closed)', async () => {
      const { svc } = build();
      await expect(svc.getAccessState('ghost')).resolves.toEqual({
        exists: false,
        approvalStatus: null,
        isActive: false,
        trial: null,
      });
    });

    it('reads through the caller transaction manager when given one (FND-047)', async () => {
      const { svc, dataSource, manager } = build();
      await svc.getAccessState('t1', manager as never);
      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('getActive', () => {
    it('compares on the database clock with an exclusive end, scoped to one live clinic', async () => {
      const { svc, dataSource } = build();
      await svc.getActive('t1');
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(params).toEqual(['t1']);
      expect(sql).toMatch(/"id" = \$1/);
      expect(sql).toMatch(/"trial_ends_at" > clock_timestamp\(\)/);
      expect(sql).toMatch(/"deleted_at" IS NULL/);
    });

    it('maps the row, or returns null when no trial is running', async () => {
      const { svc, dataSource } = build();
      const startedAt = new Date('2026-11-01T00:00:00Z');
      const endsAt = new Date('2026-11-15T00:00:00Z');
      dataSource.query.mockResolvedValueOnce([
        { trial_started_at: startedAt, trial_ends_at: endsAt },
      ]);
      await expect(svc.getActive('t1')).resolves.toEqual({ startedAt, endsAt });
      await expect(svc.getActive('t1')).resolves.toBeNull();
    });

    it('reads through the caller transaction manager when given one (FND-047)', async () => {
      const { svc, dataSource, manager } = build();
      await svc.getActive('t1', manager as never);
      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  it('hasHadTrial is true for a running OR spent window', async () => {
    const { svc, dataSource } = build();
    dataSource.query.mockResolvedValueOnce([{ '?column?': 1 }]);
    await expect(svc.hasHadTrial('t1')).resolves.toBe(true);
    await expect(svc.hasHadTrial('t1')).resolves.toBe(false);
    expect(dataSource.query.mock.calls[0][0]).not.toMatch(/clock_timestamp/);
  });
});
