import { Test, TestingModule } from '@nestjs/testing';
import { DataSource, QueryFailedError } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';

import { TenantService } from './tenant.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { TenantTrialService } from '../subscription-billing/tenant-trial.service';
import { TenantTaxProfile } from '../../entities/Payments/TenantTaxProfile';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { TenantApprovalEvent } from '../../entities/SaaS-Core/TenantApprovalEvent';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { TenantApprovalStatus } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  createMockQueryBuilder,
  MockRepository,
  MockDataSource,
  MockEntityManager,
} from '../../../test/utils/mock-factories';

describe('TenantService', () => {
  let service: TenantService;
  let tenants: MockRepository;
  let settings: MockRepository;
  let approvalEvents: MockRepository;
  let dataSource: MockDataSource;
  let manager: MockEntityManager;
  let tenantTrial: {
    startOnFirstApproval: jest.Mock;
    claimWelcomeOnApproval: jest.Mock;
  };
  let access: { assertAccess: jest.Mock; invalidate: jest.Mock };

  beforeEach(async () => {
    tenantTrial = {
      startOnFirstApproval: jest.fn().mockResolvedValue(true),
      claimWelcomeOnApproval: jest.fn().mockResolvedValue(true),
    };
    access = { assertAccess: jest.fn(), invalidate: jest.fn() };
    tenants = createMockRepository();
    settings = createMockRepository();
    approvalEvents = createMockRepository();
    manager = createMockEntityManager();
    dataSource = createMockDataSource(manager);
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        TenantService,
        { provide: getRepositoryToken(Tenant), useValue: tenants },
        { provide: getRepositoryToken(TenantSetting), useValue: settings },
        {
          provide: getRepositoryToken(TenantApprovalEvent),
          useValue: approvalEvents,
        },
        { provide: DataSource, useValue: dataSource },
        { provide: AccessControlService, useValue: access },
        { provide: ActivityAuditService, useValue: { record: jest.fn() } },
        { provide: TenantTrialService, useValue: tenantTrial },
      ],
    }).compile();
    service = moduleRef.get(TenantService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    const dto = {
      name: 'Clinic',
      slug: 'clinic',
      contactEmail: 'c@x.com',
    } as any;

    it('creates a tenant with default settings and a CREATED audit event', async () => {
      tenants.findOne.mockResolvedValueOnce(null); // slug free
      tenants.findOne.mockResolvedValueOnce(null); // email free

      await service.create(dto, 'admin-1');

      expect(manager.create).toHaveBeenCalledWith(
        Tenant,
        expect.objectContaining({ slug: 'clinic' }),
      );
      expect(manager.create).toHaveBeenCalledWith(
        TenantSetting,
        expect.any(Object),
      );
      expect(manager.create).toHaveBeenCalledWith(
        TenantApprovalEvent,
        expect.objectContaining({ action: 'CREATED', acted_by: 'admin-1' }),
      );
      // A new clinic is pending: its trial starts at approval, not now.
      expect(tenantTrial.startOnFirstApproval).not.toHaveBeenCalled();
    });

    it('rejects a taken slug', async () => {
      tenants.findOne.mockResolvedValueOnce({ id: 'existing' });
      await expect(service.create(dto, 'admin-1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('rejects a contact email already in use', async () => {
      tenants.findOne.mockResolvedValueOnce(null); // slug free
      const qb = createMockQueryBuilder();
      qb.getOne.mockResolvedValueOnce({ id: 'existing' }); // email taken
      tenants.createQueryBuilder.mockReturnValueOnce(qb);
      await expect(service.create(dto, 'admin-1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });
  });

  describe('approval lifecycle (state machine)', () => {
    it('approves a PENDING_VERIFICATION tenant and activates it', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.PENDING_VERIFICATION,
        is_active: false,
      });

      await service.approve('ten-1', 'admin-1', 'looks good');

      const saved = manager.save.mock.calls[0][0];
      expect(saved.approval_status).toBe(TenantApprovalStatus.APPROVED);
      expect(saved.is_active).toBe(true);
      // The automatic trial starts on THIS transaction, told the prior state.
      expect(tenantTrial.startOnFirstApproval).toHaveBeenCalledWith(
        manager,
        'ten-1',
        TenantApprovalStatus.PENDING_VERIFICATION,
      );
    });

    // Owner decision D4: the welcome / "trial started" message is claimed on the
    // SAME transaction as the approval, and only when a trial window was written.
    it('claims the welcome message on the approval transaction when a trial started', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.PENDING_APPROVAL,
        is_active: false,
      });

      await service.approve('ten-1', 'admin-1');

      expect(tenantTrial.claimWelcomeOnApproval).toHaveBeenCalledWith(
        manager,
        'ten-1',
      );
    });

    it('claims no welcome when no trial window was written (a re-approval)', async () => {
      tenantTrial.startOnFirstApproval.mockResolvedValueOnce(false);
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.SUSPENDED,
        is_active: false,
      });

      await service.approve('ten-1', 'admin-1');

      expect(tenantTrial.claimWelcomeOnApproval).not.toHaveBeenCalled();
    });

    it('drops the cached access decision only after the transition has committed', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.PENDING_APPROVAL,
        is_active: false,
      });
      let committed = false;
      dataSource.transaction.mockImplementationOnce(async (work: any) => {
        const out = await work(manager);
        committed = true;
        return out;
      });
      access.invalidate.mockImplementation(() => {
        expect(committed).toBe(true);
      });
      await service.approve('ten-1', 'admin-1');
      expect(access.invalidate).toHaveBeenCalledWith('ten-1');
    });

    it('a re-approval after SUSPENDED passes SUSPENDED (the trial service starts nothing for it)', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.SUSPENDED,
        is_active: false,
      });
      await service.approve('ten-1', 'admin-1');
      expect(tenantTrial.startOnFirstApproval).toHaveBeenCalledWith(
        manager,
        'ten-1',
        TenantApprovalStatus.SUSPENDED,
      );
    });

    it('never touches the trial on suspend or reject', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      });
      await service.suspend('ten-1', 'admin-1');
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-2',
        approval_status: TenantApprovalStatus.PENDING_APPROVAL,
        is_active: false,
      });
      await service.reject('ten-2', 'admin-1');
      expect(tenantTrial.startOnFirstApproval).not.toHaveBeenCalled();
    });

    it('suspends an APPROVED tenant and deactivates it', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      });
      await service.suspend('ten-1', 'admin-1');
      const saved = manager.save.mock.calls[0][0];
      expect(saved.approval_status).toBe(TenantApprovalStatus.SUSPENDED);
      expect(saved.is_active).toBe(false);
    });

    it('rejects an illegal transition (APPROVED → APPROVED is not allowed)', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      });
      await expect(service.approve('ten-1', 'admin-1')).rejects.toMatchObject({
        code: ErrorCode.BAD_REQUEST,
      });
    });

    it('throws when the tenant does not exist', async () => {
      manager.findOne.mockResolvedValueOnce(null);
      await expect(service.suspend('nope', 'admin-1')).rejects.toMatchObject({
        code: ErrorCode.TENANT_NOT_FOUND,
      });
    });
  });

  describe('default branch provisioning on approval', () => {
    it('creates one default branch when a tenant is approved with none yet', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.PENDING_VERIFICATION,
        is_active: false,
        default_timezone: 'Asia/Riyadh',
      });
      manager.count.mockResolvedValueOnce(0); // no branches yet

      await service.approve('ten-1', 'admin-1');

      expect(manager.count).toHaveBeenCalledWith(Branch, {
        where: { tenant: { id: 'ten-1' } },
      });
      expect(manager.create).toHaveBeenCalledWith(
        Branch,
        expect.objectContaining({
          name: 'Main Branch',
          timezone: 'Asia/Riyadh',
          is_active: true,
        }),
      );
    });

    // GAP-06 — a clinic that never chose a timezone must not default to UTC (3 h off Saudi time).
    it('falls back to Asia/Riyadh, not UTC, when the clinic has no timezone recorded', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.PENDING_VERIFICATION,
        is_active: false,
        default_timezone: '',
      });
      manager.count.mockResolvedValueOnce(0);

      await service.approve('ten-1', 'admin-1');

      expect(manager.create).toHaveBeenCalledWith(
        Branch,
        expect.objectContaining({ timezone: 'Asia/Riyadh' }),
      );
    });

    it('does not create a second default branch on re-approval (idempotent)', async () => {
      manager.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        approval_status: TenantApprovalStatus.SUSPENDED,
        is_active: false,
        default_timezone: 'UTC',
      });
      manager.count.mockResolvedValueOnce(1); // already has a branch

      await service.approve('ten-1', 'admin-1');

      expect(manager.create).not.toHaveBeenCalledWith(
        Branch,
        expect.anything(),
      );
    });
  });

  describe('settings', () => {
    it('lazily creates a settings row when none exists', async () => {
      settings.findOne.mockResolvedValueOnce(null);
      tenants.findOne.mockResolvedValueOnce({ id: 'ten-1' }); // findById existence check
      settings.save.mockResolvedValueOnce({ id: 'set-1' });
      const result = await service.getSettings('ten-1');
      expect(settings.save).toHaveBeenCalled();
      expect(result).toEqual({ id: 'set-1' });
    });

    it('updates existing settings', async () => {
      settings.findOne.mockResolvedValueOnce({
        id: 'set-1',
        payment_required: true,
      });
      settings.save.mockImplementationOnce(async (s: any) => s);
      const result = await service.updateSettings('ten-1', {
        paymentRequired: false,
      } as any);
      expect(result).toEqual(
        expect.objectContaining({ payment_required: false }),
      );
    });

    it('merges the T011 self-service/reminder switches, leaving unspecified fields unchanged', async () => {
      (dataSource as any).getRepository = jest.fn(() => ({
        count: jest.fn().mockResolvedValue(0),
      }));
      settings.findOne.mockResolvedValueOnce({
        id: 'set-1',
        self_cancellation_enabled: false,
        self_reschedule_enabled: false,
        reminders_enabled: false,
        reminder_lead_minutes: [],
      });
      settings.save.mockImplementationOnce(async (s: any) => s);
      const result = await service.updateSettings('ten-1', {
        selfCancellationEnabled: true,
        remindersEnabled: true,
        reminderLeadMinutes: [1440, 60],
      } as any);
      expect(result).toEqual(
        expect.objectContaining({
          self_cancellation_enabled: true,
          self_reschedule_enabled: false, // untouched by this call
          reminders_enabled: true,
          reminder_lead_minutes: [1440, 60],
        }),
      );
    });

    // Gap 4 (WhatsApp journey audit): one reminder a day ahead, not two.
    describe('Settings reminders vs the 24-hour reminder rule', () => {
      let ruleCount: jest.Mock;
      /** First count = active `reminder_24h` rule, second = active reminder message rule. */
      const counts = (libraryRule: number, reminderMessage: number) =>
        ruleCount
          .mockResolvedValueOnce(libraryRule)
          .mockResolvedValueOnce(reminderMessage);
      beforeEach(() => {
        ruleCount = jest.fn().mockResolvedValue(0);
        (dataSource as any).getRepository = jest.fn(() => ({
          count: ruleCount,
        }));
      });

      it('refuses switching reminders on at ~24h while the 24-hour rule sends one', async () => {
        counts(1, 1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: false,
          reminder_lead_minutes: [1440],
        });
        await expect(
          service.updateSettings('ten-1', { remindersEnabled: true } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'REMINDER_24H_RULE_CONFLICT' },
        });
        expect(settings.save).not.toHaveBeenCalled();
        expect(ruleCount).toHaveBeenNthCalledWith(1, {
          where: {
            tenant: { id: 'ten-1' },
            rule_key: 'reminder_24h',
            is_active: true,
          },
        });
        expect(ruleCount).toHaveBeenNthCalledWith(2, {
          where: {
            tenant: { id: 'ten-1' },
            trigger_event: 'appointment.reminder',
            is_active: true,
          },
        });
      });

      it('refuses adding a lead time near 24h to reminders that are already on', async () => {
        counts(1, 1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: true,
          reminder_lead_minutes: [60],
        });
        await expect(
          service.updateSettings('ten-1', {
            reminderLeadMinutes: [60, 1440],
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'REMINDER_24H_RULE_CONFLICT' },
        });
      });

      it('allows reminders that are not near 24h while the 24-hour rule is on', async () => {
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: false,
          reminder_lead_minutes: [],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            remindersEnabled: true,
            reminderLeadMinutes: [180, 60],
          } as any),
        ).resolves.toEqual(
          expect.objectContaining({ reminders_enabled: true }),
        );
        expect(ruleCount).not.toHaveBeenCalled();
      });

      it('allows ~24h reminders when the 24-hour rule is off', async () => {
        counts(0, 1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: false,
          reminder_lead_minutes: [],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            remindersEnabled: true,
            reminderLeadMinutes: [1440],
          } as any),
        ).resolves.toBeDefined();
      });

      it('allows ~24h reminders when Settings reminders have no message to send', async () => {
        counts(1, 0);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: false,
          reminder_lead_minutes: [],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            remindersEnabled: true,
            reminderLeadMinutes: [1440],
          } as any),
        ).resolves.toBeDefined();
      });

      it('re-saving reminders that already send at ~24h is never refused', async () => {
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: true,
          reminder_lead_minutes: [1440],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            remindersEnabled: true,
            reminderLeadMinutes: [1440, 60],
          } as any),
        ).resolves.toBeDefined();
        expect(ruleCount).not.toHaveBeenCalled();
      });

      it('switching reminders off is never refused', async () => {
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          reminders_enabled: true,
          reminder_lead_minutes: [1440],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', { remindersEnabled: false } as any),
        ).resolves.toEqual(
          expect.objectContaining({ reminders_enabled: false }),
        );
        expect(ruleCount).not.toHaveBeenCalled();
      });
    });

    // Gap 5 (WhatsApp journey audit): one visit, one post-visit message.
    describe('review requests vs the post-visit follow-up rule', () => {
      let ruleCount: jest.Mock;
      beforeEach(() => {
        ruleCount = jest.fn().mockResolvedValue(0);
        (dataSource as any).getRepository = jest.fn(() => ({
          count: ruleCount,
        }));
      });

      it('refuses switching review requests on while the post-visit rule is active', async () => {
        ruleCount.mockResolvedValue(1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          review_request_delay_minutes: [],
        });
        await expect(
          service.updateSettings('ten-1', {
            reviewRequestDelayMinutes: [60],
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'POST_VISIT_RULE_CONFLICT' },
        });
        expect(settings.save).not.toHaveBeenCalled();
        expect(ruleCount).toHaveBeenCalledWith({
          where: {
            tenant: { id: 'ten-1' },
            rule_key: 'post_visit_followup',
            is_active: true,
          },
        });
      });

      it('re-saving already-on review requests is never refused', async () => {
        ruleCount.mockResolvedValue(1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          review_request_delay_minutes: [60],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            reviewRequestDelayMinutes: [60, 120],
            paymentRequired: false,
          } as any),
        ).resolves.toEqual(
          expect.objectContaining({ review_request_delay_minutes: [60, 120] }),
        );
        expect(ruleCount).not.toHaveBeenCalled();
      });

      it('switching review requests off is never refused', async () => {
        ruleCount.mockResolvedValue(1);
        settings.findOne.mockResolvedValueOnce({
          id: 'set-1',
          review_request_delay_minutes: [60],
        });
        settings.save.mockImplementationOnce(async (s: any) => s);
        await expect(
          service.updateSettings('ten-1', {
            reviewRequestDelayMinutes: [],
          } as any),
        ).resolves.toEqual(
          expect.objectContaining({ review_request_delay_minutes: [] }),
        );
      });
    });

    it('persists the review-request delay selection', async () => {
      (dataSource as any).getRepository = jest.fn(() => ({
        count: jest.fn().mockResolvedValue(0),
      }));
      settings.findOne.mockResolvedValueOnce({
        id: 'set-1',
        review_request_delay_minutes: [],
      });
      settings.save.mockImplementationOnce(async (s: any) => s);
      const result = await service.updateSettings('ten-1', {
        reviewRequestDelayMinutes: [30, 120],
      } as any);
      expect(result).toEqual(
        expect.objectContaining({ review_request_delay_minutes: [30, 120] }),
      );
    });

    it('preserves the existing review-request delay selection when omitted', async () => {
      settings.findOne.mockResolvedValueOnce({
        id: 'set-1',
        review_request_delay_minutes: [60],
      });
      settings.save.mockImplementationOnce(async (s: any) => s);
      const result = await service.updateSettings('ten-1', {
        paymentRequired: false,
      } as any);
      expect(result).toEqual(
        expect.objectContaining({ review_request_delay_minutes: [60] }),
      );
    });
  });

  describe('queries', () => {
    it('lists tenants with status filter, search and pagination', async () => {
      tenants.findAndCount.mockResolvedValueOnce([[{ id: 'ten-1' }], 1]);
      const res = await service.findAll({
        page: 1,
        limit: 20,
        status: TenantApprovalStatus.APPROVED,
        search: 'clin',
      } as any);
      expect(res).toEqual({
        data: [{ id: 'ten-1' }],
        total: 1,
        page: 1,
        limit: 20,
      });
    });

    it('returns a tenant by id', async () => {
      tenants.findOne.mockResolvedValueOnce({ id: 'ten-1' });
      await expect(service.findById('ten-1')).resolves.toEqual({ id: 'ten-1' });
    });

    // P4-1 (015-db-api-efficiency-audit, R-09): T028's consumer analysis
    // found no consumer of the `settings` sub-object this used to join, so
    // T029 dropped the relation — plain-column `where`, one round trip
    // instead of two. This is the regression guard for that: the join must
    // never come back.
    it('loads by plain-column where — no relations, one repository call', async () => {
      tenants.findOne.mockResolvedValueOnce({ id: 'ten-1', name: 'Al-Noor' });

      const result = await service.findById('ten-1');

      expect(tenants.findOne).toHaveBeenCalledTimes(1);
      expect(tenants.findOne).toHaveBeenCalledWith({ where: { id: 'ten-1' } });
      const call = tenants.findOne.mock.calls[0][0];
      expect(call).not.toHaveProperty('relations');
      expect(result).toEqual({ id: 'ten-1', name: 'Al-Noor' });
    });

    it('returned tenant shape carries no settings key when the repository omits it', async () => {
      tenants.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        name: 'Al-Noor',
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      });

      const result = await service.findById('ten-1');

      expect(result).not.toHaveProperty('settings');
    });

    it('throws when a tenant is not found', async () => {
      tenants.findOne.mockResolvedValueOnce(null);
      await expect(service.findById('nope')).rejects.toMatchObject({
        code: ErrorCode.TENANT_NOT_FOUND,
      });
    });

    it('updates the tenant profile', async () => {
      tenants.findOne.mockResolvedValueOnce({
        id: 'ten-1',
        name: 'Old',
        contact_email: 'a@x.com',
      });
      tenants.save.mockImplementationOnce(async (t: any) => t);
      const res = await service.updateProfile('ten-1', { name: 'New' } as any);
      expect(res).toEqual(expect.objectContaining({ name: 'New' }));
    });

    describe('contact email change also re-keys the owner login', () => {
      const tenantRow = () => ({
        id: 'ten-1',
        name: 'C',
        contact_email: 'Old@X.com',
      });
      let refreshTokens: MockRepository;
      let userRepo: MockRepository;

      beforeEach(() => {
        refreshTokens = createMockRepository();
        userRepo = createMockRepository();
        (dataSource as any).getRepository = jest.fn(() => refreshTokens);
        manager.getRepository.mockImplementation(() => userRepo);
        tenants.findOne.mockResolvedValueOnce(tenantRow());
        manager.save.mockImplementation(async (t: any) => t);
      });

      it('writes a canonical email to the tenant AND the owner user, then revokes sessions', async () => {
        manager.query.mockResolvedValueOnce([{ id: 'owner-1' }]);
        const res = await service.updateProfile(
          'ten-1',
          { contactEmail: ' New@X.com ' } as any,
          'owner-1',
        );

        expect(res.contact_email).toBe('new@x.com');
        expect(userRepo.update).toHaveBeenCalledWith(
          { id: 'owner-1' },
          { email: 'new@x.com' },
        );
        expect(refreshTokens.update).toHaveBeenCalledTimes(1);
      });

      it('leaves the login untouched when no owner logs in with the old contact email', async () => {
        manager.query.mockResolvedValueOnce([]);
        await service.updateProfile(
          'ten-1',
          { contactEmail: 'new@x.com' } as any,
          'owner-1',
        );

        expect(userRepo.update).not.toHaveBeenCalled();
        expect(refreshTokens.update).not.toHaveBeenCalled();
      });

      it('refuses an email already registered to another user and revokes nothing', async () => {
        manager.query.mockResolvedValueOnce([{ id: 'owner-1' }]);
        const qb = createMockQueryBuilder();
        qb.getOne.mockResolvedValueOnce({ id: 'someone-else' });
        userRepo.createQueryBuilder.mockReturnValueOnce(qb);

        await expect(
          service.updateProfile(
            'ten-1',
            { contactEmail: 'taken@x.com' } as any,
            'owner-1',
          ),
        ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
        expect(userRepo.update).not.toHaveBeenCalled();
        expect(refreshTokens.update).not.toHaveBeenCalled();
      });

      it('maps a raced unique violation to a 409', async () => {
        manager.query.mockResolvedValueOnce([{ id: 'owner-1' }]);
        userRepo.update.mockRejectedValueOnce(
          new QueryFailedError(
            'UPDATE users',
            [],
            Object.assign(new Error('dup'), { code: '23505' }) as any,
          ),
        );

        await expect(
          service.updateProfile(
            'ten-1',
            { contactEmail: 'race@x.com' } as any,
            'owner-1',
          ),
        ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
        expect(refreshTokens.update).not.toHaveBeenCalled();
      });

      it('is a plain profile save when the email only differs by case', async () => {
        await service.updateProfile('ten-1', {
          contactEmail: 'old@x.com',
          name: 'N',
        } as any);
        expect(dataSource.transaction).not.toHaveBeenCalled();
        expect(tenants.save).toHaveBeenCalled();
      });
    });

    describe('legal identity must match the Tax Profile (settings audit T-09)', () => {
      let taxProfiles: MockRepository;
      let taxVersions: MockRepository;
      const tenantRow = () => ({
        id: 'ten-1',
        name: 'C',
        contact_email: 'a@x.com',
        legal_name: 'Old Legal Co.',
        commercial_registration_number: '1010000000',
      });

      beforeEach(() => {
        taxProfiles = createMockRepository();
        taxVersions = createMockRepository();
        manager.getRepository.mockImplementation((entity: unknown) =>
          entity === TenantTaxProfile ? taxProfiles : taxVersions,
        );
        tenants.findOne.mockResolvedValueOnce(tenantRow());
        tenants.save.mockImplementation(async (t: any) => t);
      });

      const withTaxProfile = (version: Record<string, unknown>) => {
        taxProfiles.findOne.mockResolvedValueOnce({
          tenantId: 'ten-1',
          current_version_id: 'tpv-1',
        });
        taxVersions.findOne.mockResolvedValueOnce({ id: 'tpv-1', ...version });
      };

      it('saves a legal name and CR that match the Tax Profile (Arabic or English name)', async () => {
        withTaxProfile({
          legal_name_ar: 'شركة زياراتي',
          legal_name_en: 'Ziyarati Co.',
          cr_number: '1010123456',
        });
        const res = await service.updateProfile('ten-1', {
          legalName: '  ziyarati   co. ',
          commercialRegistrationNumber: '1010123456',
        } as any);
        expect(res.legal_name).toBe('  ziyarati   co. ');
        expect(res.commercial_registration_number).toBe('1010123456');
        expect(tenants.save).toHaveBeenCalled();
      });

      it('refuses a conflicting legal name with 422 LEGAL_IDENTITY_CONFLICT and writes nothing', async () => {
        withTaxProfile({
          legal_name_ar: 'شركة زياراتي',
          legal_name_en: 'Ziyarati Co.',
          cr_number: '1010123456',
        });
        await expect(
          service.updateProfile('ten-1', {
            legalName: 'Another Name LLC',
          } as any),
        ).rejects.toMatchObject({
          code: ErrorCode.UNPROCESSABLE_ENTITY,
          publicContext: {
            reason: 'LEGAL_IDENTITY_CONFLICT',
            fields: ['legalName'],
          },
        });
        expect(tenants.save).not.toHaveBeenCalled();
        expect(taxVersions.save).not.toHaveBeenCalled();
      });

      it('refuses a conflicting CR number and names that field only', async () => {
        withTaxProfile({
          legal_name_ar: 'شركة زياراتي',
          legal_name_en: null,
          cr_number: '1010123456',
        });
        await expect(
          service.updateProfile('ten-1', {
            commercialRegistrationNumber: '2020999999',
          } as any),
        ).rejects.toMatchObject({
          code: ErrorCode.UNPROCESSABLE_ENTITY,
          publicContext: {
            reason: 'LEGAL_IDENTITY_CONFLICT',
            fields: ['commercialRegistrationNumber'],
          },
        });
        expect(tenants.save).not.toHaveBeenCalled();
      });

      it('saves freely when the clinic has no Tax Profile (existing fallback)', async () => {
        taxProfiles.findOne.mockResolvedValueOnce(null);
        const res = await service.updateProfile('ten-1', {
          legalName: 'Any Name',
          commercialRegistrationNumber: '3030303030',
        } as any);
        expect(res.legal_name).toBe('Any Name');
        expect(taxVersions.findOne).not.toHaveBeenCalled();
      });

      it('saves a value the Tax Profile leaves empty', async () => {
        withTaxProfile({
          legal_name_ar: null,
          legal_name_en: null,
          cr_number: null,
        });
        const res = await service.updateProfile('ten-1', {
          legalName: 'Any Name',
        } as any);
        expect(res.legal_name).toBe('Any Name');
      });

      it('does not re-judge unchanged values, so an unrelated edit still saves', async () => {
        const res = await service.updateProfile('ten-1', {
          legalName: 'Old Legal Co.',
          contactPhone: '+966500000001',
        } as any);
        expect(res.contact_phone).toBe('+966500000001');
        expect(taxProfiles.findOne).not.toHaveBeenCalled();
      });
    });

    it('returns the approval-event history', async () => {
      tenants.findOne.mockResolvedValueOnce({ id: 'ten-1', settings: null });
      approvalEvents.find.mockResolvedValueOnce([
        { id: 'ev-1', action: 'APPROVED' },
      ]);
      await expect(service.getApprovalEvents('ten-1')).resolves.toEqual([
        { id: 'ev-1', action: 'APPROVED' },
      ]);
    });
  });
});
