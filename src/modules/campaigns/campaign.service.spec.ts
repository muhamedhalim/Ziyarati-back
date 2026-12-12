import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { CampaignService } from './campaign.service';
import { Campaign } from '../../entities/Campaigns/Campaign';
import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { CustomerSegment } from '../../entities/CRM/CustomerSegment';
import { UsageService } from '../subscription-billing/usage.service';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { CustomerSegmentService } from '../crm/customer-segment.service';
import { CampaignLifecycle } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const USER = 'u1';

describe('CampaignService', () => {
  let service: CampaignService;
  let campaigns: MockRepository;
  let templates: MockRepository;
  let accounts: MockRepository;
  let segments: MockRepository;
  let usage: {
    assertWithinLimit: jest.Mock;
    increment: jest.Mock;
    incrementIfWithinLimit: jest.Mock;
  };
  let subscriptions: { assertBillableActionAllowed: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let audiences: {
    assertTagsBelongToTenant: jest.Mock;
    previewAudience: jest.Mock;
  };

  beforeEach(async () => {
    campaigns = createMockRepository();
    templates = createMockRepository();
    templates.exists.mockResolvedValue(true);
    accounts = createMockRepository();
    accounts.exists.mockResolvedValue(true);
    segments = createMockRepository();
    segments.exists.mockResolvedValue(true);
    usage = {
      assertWithinLimit: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn().mockResolvedValue(undefined),
      incrementIfWithinLimit: jest
        .fn()
        .mockResolvedValue({ applied: true, used: 0, limit: 100 }),
    };
    subscriptions = {
      assertBillableActionAllowed: jest.fn().mockResolvedValue(undefined),
    };
    // FND-034: CampaignService.create now runs inside a transaction — the
    // fake manager routes getRepository(Campaign) back to the SAME mock repo
    // so existing assertions on campaigns.create/save keep working unchanged.
    audiences = {
      assertTagsBelongToTenant: jest.fn().mockResolvedValue(undefined),
      previewAudience: jest.fn(),
    };
    dataSource = {
      transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) =>
        fn({ getRepository: () => campaigns }),
      ),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignService,
        { provide: getRepositoryToken(Campaign), useValue: campaigns },
        { provide: getRepositoryToken(WhatsappTemplate), useValue: templates },
        { provide: getRepositoryToken(WhatsappAccount), useValue: accounts },
        { provide: getRepositoryToken(CustomerSegment), useValue: segments },
        { provide: UsageService, useValue: usage },
        { provide: DataSource, useValue: dataSource },
        { provide: SubscriptionService, useValue: subscriptions },
        { provide: CustomerSegmentService, useValue: audiences },
      ],
    }).compile();
    service = moduleRef.get(CampaignService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    it('enforces quota atomically (inside the transaction) and creates a DRAFT', async () => {
      campaigns.save.mockResolvedValueOnce({ id: 'camp1' });
      campaigns.findOne.mockResolvedValueOnce({ id: 'camp1' });
      await service.create(TENANT, USER, {
        name: 'Promo',
        templateId: 'tpl1',
      } as any);
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        'CAMPAIGNS',
        1,
        expect.anything(), // the transaction's manager
      );
      const created = campaigns.create.mock.calls[0][0];
      expect(created.lifecycle).toBe(CampaignLifecycle.DRAFT);
    });

    // FND-034 regression guard: quota exhaustion refuses the create, and — since
    // the check now runs inside the same transaction as the insert — nothing
    // is created.
    it('refuses to create when the quota is exhausted', async () => {
      usage.incrementIfWithinLimit.mockResolvedValueOnce({
        applied: false,
        used: 100,
        limit: 100,
      });
      await expect(
        service.create(TENANT, USER, {
          name: 'Promo',
          templateId: 'tpl1',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
      expect(campaigns.save).not.toHaveBeenCalled();
    });

    // FND-031/T082 — repeated at this shared seam so a queued/worker call is
    // covered too, not just the HTTP path (SubscriptionAccessGuard).
    it('refuses to create once grace-expired', async () => {
      subscriptions.assertBillableActionAllowed.mockRejectedValueOnce(
        Object.assign(new Error('grace expired'), {
          code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED,
        }),
      );
      await expect(
        service.create(TENANT, USER, { name: 'x', templateId: 'tpl1' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED,
      });
      expect(campaigns.save).not.toHaveBeenCalled();
    });

    it('rejects a template not in the tenant with 422', async () => {
      templates.exists.mockResolvedValueOnce(false);
      await expect(
        service.create(TENANT, USER, { name: 'x', templateId: 'bad' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    // T124 (FR-S001) — a segment from another tenant must never be attachable.
    it('rejects a segment not in the tenant with 422, before any insert', async () => {
      segments.exists.mockResolvedValueOnce(false);
      await expect(
        service.create(TENANT, USER, {
          name: 'x',
          segmentId: 'foreign-seg',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(campaigns.save).not.toHaveBeenCalled();
    });

    it('attaches a tenant-owned segment', async () => {
      campaigns.save.mockResolvedValueOnce({ id: 'camp1' });
      campaigns.findOne.mockResolvedValueOnce({ id: 'camp1' });
      await service.create(TENANT, USER, {
        name: 'x',
        segmentId: 'seg-1',
      } as any);
      expect(segments.exists).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'seg-1',
            tenant: { id: TENANT },
          }),
        }),
      );
      const created = campaigns.create.mock.calls[0][0];
      expect(created.audience_segment).toEqual({ id: 'seg-1' });
    });

    // Regression guard — the DTO/service previously silently dropped these
    // (validation would 400 an EMAIL campaign entirely; the fields were also
    // never persisted even after being added to the DTO), found by the T140
    // frontend implementation.
    it('persists channel/email_subject/email_body, defaulting channel to WHATSAPP', async () => {
      campaigns.save.mockResolvedValue({ id: 'camp1' });
      campaigns.findOne.mockResolvedValue({ id: 'camp1' });
      await service.create(TENANT, USER, { name: 'x' } as any);
      expect(campaigns.create.mock.calls[0][0].channel).toBe('WHATSAPP');

      await service.create(TENANT, USER, {
        name: 'y',
        channel: 'EMAIL',
        email_subject: 'Hello',
        email_body: 'Body',
      } as any);
      const created = campaigns.create.mock.calls[1][0];
      expect(created.channel).toBe('EMAIL');
      expect(created.email_subject).toBe('Hello');
      expect(created.email_body).toBe('Body');
    });
  });

  describe('update', () => {
    it('refuses to edit a non-editable lifecycle', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: 'camp1',
        lifecycle: CampaignLifecycle.ACTIVE,
      });
      await expect(
        service.update(TENANT, 'camp1', { name: 'x' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('edits a DRAFT campaign', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      await service.update(TENANT, 'camp1', { name: 'New' } as any);
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'New' }),
      );
    });

    // T124 — existing (non-segment) campaigns are unaffected by the new field.
    it('leaves audience_segment untouched when segmentId is not provided', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
        audience_segment: { id: 'existing-seg' },
      });
      await service.update(TENANT, 'camp1', { name: 'New' } as any);
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({ audience_segment: { id: 'existing-seg' } }),
      );
      expect(segments.exists).not.toHaveBeenCalled();
    });

    it('rejects attaching a segment from another tenant on update', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      segments.exists.mockResolvedValueOnce(false);
      await expect(
        service.update(TENANT, 'camp1', { segmentId: 'foreign-seg' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(campaigns.save).not.toHaveBeenCalled();
    });

    it('updates channel/email_subject/email_body when provided', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      await service.update(TENANT, 'camp1', {
        channel: 'EMAIL',
        email_subject: 'New subject',
        email_body: 'New body',
      } as any);
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'EMAIL',
          email_subject: 'New subject',
          email_body: 'New body',
        }),
      );
    });
  });

  describe('CRM tag audience filter', () => {
    const TAG_A = '11111111-1111-4111-8111-111111111111';
    const TAG_B = '22222222-2222-4222-8222-222222222222';

    it('create saves the selected tags (de-duplicated) and the match mode', async () => {
      campaigns.save.mockResolvedValueOnce({ id: 'camp1' });
      campaigns.findOne.mockResolvedValueOnce({ id: 'camp1' });
      await service.create(TENANT, USER, {
        name: 'Tagged',
        audienceTagIds: [TAG_A, TAG_B, TAG_A],
        audienceTagMatch: 'ALL',
      } as any);
      expect(audiences.assertTagsBelongToTenant).toHaveBeenCalledWith(TENANT, [
        TAG_A,
        TAG_B,
      ]);
      const created = campaigns.create.mock.calls[0][0];
      expect(created.audience_tag_ids).toEqual([TAG_A, TAG_B]);
      expect(created.audience_tag_match).toBe('ALL');
    });

    it('create without tags stores the "no tag filter" default (legacy shape)', async () => {
      campaigns.save.mockResolvedValueOnce({ id: 'camp1' });
      campaigns.findOne.mockResolvedValueOnce({ id: 'camp1' });
      await service.create(TENANT, USER, { name: 'Plain' } as any);
      const created = campaigns.create.mock.calls[0][0];
      expect(created.audience_tag_ids).toEqual([]);
      expect(created.audience_tag_match).toBe('ANY');
    });

    it('create rejects a tag that is not in the tenant before any insert', async () => {
      audiences.assertTagsBelongToTenant.mockRejectedValueOnce(
        Object.assign(new Error('foreign'), {
          code: ErrorCode.UNPROCESSABLE_ENTITY,
        }),
      );
      await expect(
        service.create(TENANT, USER, {
          name: 'x',
          audienceTagIds: [TAG_A],
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(campaigns.save).not.toHaveBeenCalled();
      expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    });

    it('update changes the tags and match mode', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
        audience_tag_ids: [TAG_A],
        audience_tag_match: 'ANY',
      });
      await service.update(TENANT, 'camp1', {
        audienceTagIds: [TAG_B],
        audienceTagMatch: 'ALL',
      } as any);
      expect(audiences.assertTagsBelongToTenant).toHaveBeenCalledWith(TENANT, [
        TAG_B,
      ]);
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({
          audience_tag_ids: [TAG_B],
          audience_tag_match: 'ALL',
        }),
      );
    });

    it('update with an empty list clears the filter', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
        audience_tag_ids: [TAG_A],
        audience_tag_match: 'ALL',
      });
      await service.update(TENANT, 'camp1', { audienceTagIds: [] } as any);
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({ audience_tag_ids: [] }),
      );
    });

    it('update that does not mention tags leaves them (and skips validation)', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
        audience_tag_ids: [TAG_A],
        audience_tag_match: 'ALL',
      });
      await service.update(TENANT, 'camp1', { name: 'Renamed' } as any);
      expect(audiences.assertTagsBelongToTenant).not.toHaveBeenCalled();
      expect(campaigns.save).toHaveBeenCalledWith(
        expect.objectContaining({
          audience_tag_ids: [TAG_A],
          audience_tag_match: 'ALL',
        }),
      );
    });

    it('update rejects a foreign tag and saves nothing', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      audiences.assertTagsBelongToTenant.mockRejectedValueOnce(
        Object.assign(new Error('foreign'), {
          code: ErrorCode.UNPROCESSABLE_ENTITY,
        }),
      );
      await expect(
        service.update(TENANT, 'camp1', { audienceTagIds: [TAG_A] } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(campaigns.save).not.toHaveBeenCalled();
    });

    it('duplicate carries the tag filter over', async () => {
      campaigns.findOne.mockResolvedValue({
        id: 'camp1',
        name: 'Promo',
        type: 'PROMOTION',
        throttle_per_minute: 30,
        audience_tag_ids: [TAG_A, TAG_B],
        audience_tag_match: 'ALL',
      });
      campaigns.save.mockResolvedValue({ id: 'copy' });
      await service.duplicate(TENANT, USER, 'camp1');
      const created = campaigns.create.mock.calls[0][0];
      expect(created.audience_tag_ids).toEqual([TAG_A, TAG_B]);
      expect(created.audience_tag_match).toBe('ALL');
    });

    it('previewAudience delegates with the tenant from the caller, de-duplicated tags and ANY default', async () => {
      audiences.previewAudience.mockResolvedValue({ count: 3 });
      const res = await service.previewAudience(TENANT, {
        audienceTagIds: [TAG_A, TAG_A],
        segmentId: undefined,
        page: 2,
        limit: 10,
      } as any);
      expect(res).toEqual({ count: 3 });
      expect(audiences.previewAudience).toHaveBeenCalledWith(
        TENANT,
        { segmentId: null, tagIds: [TAG_A], tagMatch: 'ANY' },
        2,
        10,
      );
    });
  });

  describe('lifecycle ops', () => {
    it('findOne throws for an unknown campaign', async () => {
      campaigns.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne(TENANT, 'x')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('archive soft-hides and sets ARCHIVED lifecycle', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      campaigns.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.archive(TENANT, 'camp1');
      expect(res.lifecycle).toBe(CampaignLifecycle.ARCHIVED);
      expect(res.deleted_at).toBeInstanceOf(Date);
    });

    it('remove hard-deletes a DRAFT, scoped to the tenant', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: 'camp1',
        lifecycle: CampaignLifecycle.DRAFT,
      });
      await service.remove(TENANT, 'camp1');
      expect(campaigns.delete).toHaveBeenCalledWith({
        id: 'camp1',
        tenant: { id: TENANT },
      });
    });

    it.each([
      CampaignLifecycle.SCHEDULED,
      CampaignLifecycle.ACTIVE,
      CampaignLifecycle.PAUSED,
    ])(
      'remove refuses a %s campaign with CONFLICT and deletes nothing',
      async (lifecycle) => {
        campaigns.findOne.mockResolvedValueOnce({ id: 'camp1', lifecycle });
        await expect(service.remove(TENANT, 'camp1')).rejects.toMatchObject({
          code: ErrorCode.CONFLICT,
        });
        expect(campaigns.delete).not.toHaveBeenCalled();
      },
    );

    it('duplicate clones config into a new DRAFT', async () => {
      campaigns.findOne
        .mockResolvedValueOnce({
          id: 'camp1',
          name: 'Promo',
          type: 'PROMOTION',
          segment: {},
          throttle_per_minute: 30,
        })
        .mockResolvedValueOnce({ id: 'camp2' });
      campaigns.save.mockResolvedValueOnce({ id: 'camp2' });
      await service.duplicate(TENANT, USER, 'camp1');
      const copy = campaigns.create.mock.calls[0][0];
      expect(copy.name).toBe('Promo (Copy)');
      expect(copy.lifecycle).toBe(CampaignLifecycle.DRAFT);
    });

    it('SUB-08: a duplicate is admitted against the monthly cap inside the insert transaction', async () => {
      campaigns.findOne
        .mockResolvedValueOnce({
          id: 'camp1',
          name: 'Promo',
          type: 'PROMOTION',
        })
        .mockResolvedValueOnce({ id: 'camp2' });
      campaigns.save.mockResolvedValueOnce({ id: 'camp2' });
      await service.duplicate(TENANT, USER, 'camp1');
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        'CAMPAIGNS',
        1,
        expect.anything(),
      );
    });

    it('SUB-08: at the cap nothing is copied and the refusal is a 422', async () => {
      usage.incrementIfWithinLimit.mockResolvedValueOnce({
        applied: false,
        used: 100,
        limit: 100,
      });
      campaigns.findOne.mockResolvedValueOnce({
        id: 'camp1',
        name: 'Promo',
        type: 'PROMOTION',
      });
      await expect(
        service.duplicate(TENANT, USER, 'camp1'),
      ).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
      expect(campaigns.save).not.toHaveBeenCalled();
    });
  });
});
