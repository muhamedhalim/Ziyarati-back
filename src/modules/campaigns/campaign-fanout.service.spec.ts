import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { CampaignFanoutService } from './campaign-fanout.service';
import { CampaignRun } from '../../entities/Campaigns/CampaignRun';
import { CampaignRecipient } from '../../entities/Campaigns/CampaignRecipient';
import { Campaign } from '../../entities/Campaigns/Campaign';
import { CampaignExecution } from '../../entities/enums';
import { CustomerSegmentService } from '../crm/customer-segment.service';
import { QueueService } from '../../queue/queue.service';
import {
  createMockRepository,
  createMockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 'tenant-1';
const CAMPAIGN = 'campaign-1';
const RUN = 'run-1';

describe('CampaignFanoutService — segment-aware fan-out (T125, FR-S007)', () => {
  let service: CampaignFanoutService;
  let runs: MockRepository;
  let recipients: MockRepository;
  let campaigns: MockRepository;
  let segments: { resolve: jest.Mock; resolveAudience: jest.Mock };
  let queue: {
    enqueueCampaignRecipientsBulk: jest.Mock;
    enqueueCampaignFanoutChunk: jest.Mock;
  };

  beforeEach(async () => {
    runs = createMockRepository();
    runs.findOne.mockResolvedValue({
      id: RUN,
      execution: CampaignExecution.PROCESSING,
    });
    recipients = createMockRepository();
    campaigns = createMockRepository();
    segments = { resolve: jest.fn(), resolveAudience: jest.fn() };
    queue = {
      enqueueCampaignRecipientsBulk: jest.fn().mockResolvedValue(undefined),
      enqueueCampaignFanoutChunk: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignFanoutService,
        { provide: getRepositoryToken(CampaignRun), useValue: runs },
        {
          provide: getRepositoryToken(CampaignRecipient),
          useValue: recipients,
        },
        { provide: getRepositoryToken(Campaign), useValue: campaigns },
        { provide: QueueService, useValue: queue },
        { provide: CustomerSegmentService, useValue: segments },
      ],
    }).compile();
    service = moduleRef.get(CampaignFanoutService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('explicit-list campaigns (no segment) — pre-existing behaviour, unaffected', () => {
    it('reads PENDING recipient rows directly, never calling segments.resolve', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: null,
      });
      const qb = createMockQueryBuilder();
      qb.getRawMany.mockResolvedValueOnce([{ id: 'rec-1' }, { id: 'rec-2' }]);
      recipients.createQueryBuilder.mockReturnValueOnce(qb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(segments.resolve).not.toHaveBeenCalled();
      expect(queue.enqueueCampaignRecipientsBulk).toHaveBeenCalledWith([
        {
          data: {
            tenantId: TENANT,
            campaignId: CAMPAIGN,
            runId: RUN,
            recipientId: 'rec-1',
            correlationId: undefined,
          },
        },
        {
          data: {
            tenantId: TENANT,
            campaignId: CAMPAIGN,
            runId: RUN,
            recipientId: 'rec-2',
            correlationId: undefined,
          },
        },
      ]);
      expect(result.enqueued).toBe(2);
    });

    it('settles the run COMPLETED, gated on the counts, when the window is empty', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: null,
      });
      const selectQb = createMockQueryBuilder();
      selectQb.getRawMany.mockResolvedValueOnce([]);
      const updateQb = createMockQueryBuilder();
      recipients.createQueryBuilder.mockReturnValueOnce(selectQb);
      runs.createQueryBuilder.mockReturnValueOnce(updateQb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(updateQb.andWhere).toHaveBeenCalledWith(
        '(sent + failed + skipped) >= total_recipients',
      );
      expect(result).toEqual({ enqueued: 0, nextCursor: null });
    });
  });

  describe('segment campaigns — resolves live, materialises PENDING rows, then enqueues', () => {
    it('resolves one keyset window of customer ids and enqueues their (freshly inserted) recipient rows', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: { id: 'seg-1' },
      });
      segments.resolve.mockResolvedValueOnce({
        customerIds: ['cust-1', 'cust-2'],
        nextCursor: 'cust-2',
      });
      const insertQb = createMockQueryBuilder();
      const selectQb = createMockQueryBuilder();
      selectQb.getRawMany.mockResolvedValueOnce([
        { id: 'rec-1' },
        { id: 'rec-2' },
      ]);
      recipients.createQueryBuilder
        .mockReturnValueOnce(insertQb)
        .mockReturnValueOnce(selectQb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(segments.resolve).toHaveBeenCalledWith(
        TENANT,
        'seg-1',
        null,
        expect.any(Number),
      );
      expect(insertQb.insert).toHaveBeenCalled();
      expect(insertQb.orIgnore).toHaveBeenCalled();
      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ customer: { id: 'cust-1' } }),
        expect.objectContaining({ customer: { id: 'cust-2' } }),
      ]);
      expect(queue.enqueueCampaignRecipientsBulk).toHaveBeenCalledWith([
        expect.objectContaining({
          data: expect.objectContaining({ recipientId: 'rec-1' }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({ recipientId: 'rec-2' }),
        }),
      ]);
      expect(result.enqueued).toBe(2);
      expect(result.nextCursor).toBe('cust-2');
    });

    it('enqueues the NEXT chunk with the customer-id cursor, not a recipient id', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: { id: 'seg-1' },
      });
      segments.resolve.mockResolvedValueOnce({
        customerIds: ['cust-1'],
        nextCursor: 'cust-1',
      });
      const insertQb = createMockQueryBuilder();
      const selectQb = createMockQueryBuilder();
      selectQb.getRawMany.mockResolvedValueOnce([{ id: 'rec-1' }]);
      recipients.createQueryBuilder
        .mockReturnValueOnce(insertQb)
        .mockReturnValueOnce(selectQb);

      await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(queue.enqueueCampaignFanoutChunk).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: 'cust-1' }),
      );
    });

    it('completes the run UNCONDITIONALLY (no count gate) once segment resolution is exhausted', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: { id: 'seg-1' },
      });
      segments.resolve.mockResolvedValueOnce({
        customerIds: [],
        nextCursor: null,
      });
      const updateQb = createMockQueryBuilder();
      runs.createQueryBuilder.mockReturnValueOnce(updateQb);

      const result = await service.handleChunk(
        TENANT,
        CAMPAIGN,
        RUN,
        'cust-99',
      );

      expect(updateQb.set).toHaveBeenCalledWith(
        expect.objectContaining({ execution: CampaignExecution.COMPLETED }),
      );
      // Unlike the explicit-list path, no count-matching gate is applied.
      expect(updateQb.andWhere).not.toHaveBeenCalledWith(
        '(sent + failed + skipped) >= total_recipients',
      );
      expect(result).toEqual({ enqueued: 0, nextCursor: null });
    });

    it('a retried chunk (orIgnore hit) only enqueues rows still PENDING, never a re-dispatch', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: { id: 'seg-1' },
      });
      segments.resolve.mockResolvedValueOnce({
        customerIds: ['cust-1', 'cust-2'],
        nextCursor: 'cust-2',
      });
      const insertQb = createMockQueryBuilder();
      const selectQb = createMockQueryBuilder();
      // cust-1's row already dispatched by a prior attempt of this same chunk —
      // the re-select only returns cust-2's still-PENDING row.
      selectQb.getRawMany.mockResolvedValueOnce([{ id: 'rec-2' }]);
      recipients.createQueryBuilder
        .mockReturnValueOnce(insertQb)
        .mockReturnValueOnce(selectQb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(result.enqueued).toBe(1);
      expect(queue.enqueueCampaignRecipientsBulk).toHaveBeenCalledWith([
        expect.objectContaining({
          data: expect.objectContaining({ recipientId: 'rec-2' }),
        }),
      ]);
    });
  });

  it('does nothing if the run is not PROCESSING (cancelled/failed/completed before the relay published)', async () => {
    runs.findOne.mockResolvedValueOnce({
      id: RUN,
      execution: CampaignExecution.COMPLETED,
    });
    const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);
    expect(result).toEqual({ enqueued: 0, nextCursor: null });
    expect(campaigns.findOne).not.toHaveBeenCalled();
  });

  describe('CRM-tag audience campaigns - same live materialise-then-enqueue path', () => {
    const TAG_A = '11111111-1111-4111-8111-111111111111';

    const arrange = (
      campaign: Record<string, unknown>,
      customerIds: string[],
      nextCursor: string | null,
    ) => {
      campaigns.findOne.mockResolvedValueOnce({ id: CAMPAIGN, ...campaign });
      segments.resolveAudience.mockResolvedValueOnce({
        customerIds,
        nextCursor,
      });
      const insertQb = createMockQueryBuilder();
      const selectQb = createMockQueryBuilder();
      selectQb.getRawMany.mockResolvedValueOnce(
        customerIds.map((_, i) => ({ id: `rec-${i + 1}` })),
      );
      recipients.createQueryBuilder
        .mockReturnValueOnce(insertQb)
        .mockReturnValueOnce(selectQb);
      return insertQb;
    };

    it('resolves through the SAVED tag filter (tenant, tags, match), never the segment-only path', async () => {
      const insertQb = arrange(
        {
          audience_segment: null,
          audience_tag_ids: [TAG_A],
          audience_tag_match: 'ALL',
        },
        ['cust-1', 'cust-2'],
        'cust-2',
      );

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(segments.resolve).not.toHaveBeenCalled();
      expect(segments.resolveAudience).toHaveBeenCalledWith(
        TENANT,
        { segmentId: null, tagIds: [TAG_A], tagMatch: 'ALL' },
        null,
        expect.any(Number),
      );
      expect(insertQb.orIgnore).toHaveBeenCalled(); // a retried chunk stays idempotent
      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ customer: { id: 'cust-1' } }),
        expect.objectContaining({ customer: { id: 'cust-2' } }),
      ]);
      expect(queue.enqueueCampaignRecipientsBulk).toHaveBeenCalledTimes(1);
      expect(queue.enqueueCampaignFanoutChunk).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: 'cust-2' }),
      );
      expect(result.enqueued).toBe(2);
    });

    it('a segment AND tags are resolved together (intersection)', async () => {
      arrange(
        {
          audience_segment: { id: 'seg-1' },
          audience_tag_ids: [TAG_A],
          audience_tag_match: 'ANY',
        },
        ['cust-1'],
        null,
      );
      await service.handleChunk(TENANT, CAMPAIGN, RUN, 'cur-0');
      expect(segments.resolve).not.toHaveBeenCalled();
      expect(segments.resolveAudience).toHaveBeenCalledWith(
        TENANT,
        { segmentId: 'seg-1', tagIds: [TAG_A], tagMatch: 'ANY' },
        'cur-0',
        expect.any(Number),
      );
    });

    it('an exhausted tag audience completes the run (an emptied audience sends to nobody, not everyone)', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_tag_ids: [TAG_A],
        audience_tag_match: 'ANY',
      });
      segments.resolveAudience.mockResolvedValueOnce({
        customerIds: [],
        nextCursor: null,
      });
      const completeQb = createMockQueryBuilder();
      runs.createQueryBuilder.mockReturnValueOnce(completeQb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(result.enqueued).toBe(0);
      expect(completeQb.execute).toHaveBeenCalled();
      expect(queue.enqueueCampaignRecipientsBulk).not.toHaveBeenCalled();
      expect(recipients.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('legacy shapes are unchanged: empty tags + segment => original segment path; empty tags + no segment => explicit list', async () => {
      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: { id: 'seg-1' },
        audience_tag_ids: [],
        audience_tag_match: 'ANY',
      });
      segments.resolve.mockResolvedValueOnce({
        customerIds: [],
        nextCursor: null,
      });
      runs.createQueryBuilder.mockReturnValueOnce(createMockQueryBuilder());
      await service.handleChunk(TENANT, CAMPAIGN, RUN, null);
      expect(segments.resolve).toHaveBeenCalledWith(
        TENANT,
        'seg-1',
        null,
        expect.any(Number),
      );
      expect(segments.resolveAudience).not.toHaveBeenCalled();

      campaigns.findOne.mockResolvedValueOnce({
        id: CAMPAIGN,
        audience_segment: null,
        audience_tag_ids: [],
      });
      const qb = createMockQueryBuilder();
      qb.getRawMany.mockResolvedValueOnce([{ id: 'rec-1' }]);
      recipients.createQueryBuilder.mockReturnValueOnce(qb);
      await service.handleChunk(TENANT, CAMPAIGN, RUN, null);
      expect(segments.resolveAudience).not.toHaveBeenCalled();
    });
  });

  describe('dynamic audience on a RETRY run - nobody an earlier run already handled is messaged again', () => {
    const TAG_A = '11111111-1111-4111-8111-111111111111';
    const tagged = {
      id: CAMPAIGN,
      audience_tag_ids: [TAG_A],
      audience_tag_match: 'ANY',
    };

    it('skips customers an earlier run DISPATCHED / SKIPPED, enqueues the rest', async () => {
      campaigns.findOne.mockResolvedValueOnce(tagged);
      segments.resolveAudience.mockResolvedValueOnce({
        customerIds: ['cust-sent', 'cust-failed-before', 'cust-new'],
        nextCursor: null,
      });
      recipients.find.mockResolvedValueOnce([
        { customer: { id: 'cust-sent' } },
      ]);
      const insertQb = createMockQueryBuilder();
      const selectQb = createMockQueryBuilder();
      selectQb.getRawMany.mockResolvedValueOnce([
        { id: 'rec-a' },
        { id: 'rec-b' },
      ]);
      recipients.createQueryBuilder
        .mockReturnValueOnce(insertQb)
        .mockReturnValueOnce(selectQb);

      await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      // the exclusion is looked up in OTHER runs of this campaign, settled statuses only
      const where = recipients.find.mock.calls[0][0].where;
      expect(where.campaign).toEqual({ id: CAMPAIGN });
      expect(JSON.stringify(where.processing)).toContain('DISPATCHED');
      expect(JSON.stringify(where.processing)).toContain('SKIPPED');
      expect(JSON.stringify(where.processing)).not.toContain('FAILED');
      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ customer: { id: 'cust-failed-before' } }),
        expect.objectContaining({ customer: { id: 'cust-new' } }),
      ]);
    });

    it('everyone already handled + last window => the run completes (no stuck PROCESSING run)', async () => {
      campaigns.findOne.mockResolvedValueOnce(tagged);
      segments.resolveAudience.mockResolvedValueOnce({
        customerIds: ['cust-sent'],
        nextCursor: null,
      });
      recipients.find.mockResolvedValueOnce([
        { customer: { id: 'cust-sent' } },
      ]);
      const completeQb = createMockQueryBuilder();
      runs.createQueryBuilder.mockReturnValueOnce(completeQb);

      const result = await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(result.enqueued).toBe(0);
      expect(completeQb.execute).toHaveBeenCalled();
      expect(recipients.createQueryBuilder).not.toHaveBeenCalled();
      expect(queue.enqueueCampaignRecipientsBulk).not.toHaveBeenCalled();
    });

    it('everyone already handled + more windows => moves on to the next chunk', async () => {
      campaigns.findOne.mockResolvedValueOnce(tagged);
      segments.resolveAudience.mockResolvedValueOnce({
        customerIds: ['cust-sent'],
        nextCursor: 'cust-sent',
      });
      recipients.find.mockResolvedValueOnce([
        { customer: { id: 'cust-sent' } },
      ]);

      await service.handleChunk(TENANT, CAMPAIGN, RUN, null);

      expect(queue.enqueueCampaignFanoutChunk).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: 'cust-sent' }),
      );
      expect(queue.enqueueCampaignRecipientsBulk).not.toHaveBeenCalled();
      expect(runs.createQueryBuilder).not.toHaveBeenCalled();
    });
  });
});
