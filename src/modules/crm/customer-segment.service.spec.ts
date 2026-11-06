import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { CustomerSegmentService } from './customer-segment.service';
import { SegmentQueryBuilder } from './segment-query.builder';
import { CustomerSegment } from '../../entities/CRM/CustomerSegment';
import { SegmentField, SegmentOperator } from './segment.constants';
import { AppError } from '../../common/errors';
import {
  createMockRepository,
  createMockDataSource,
  MockRepository,
  MockDataSource,
} from '../../../test/utils/mock-factories';

const TENANT = 'tenant-1';

describe('CustomerSegmentService (T122 — FR-S001-S012)', () => {
  let service: CustomerSegmentService;
  let segments: MockRepository;
  let dataSource: MockDataSource;

  beforeEach(async () => {
    segments = createMockRepository();
    dataSource = createMockDataSource();

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerSegmentService,
        SegmentQueryBuilder,
        { provide: getRepositoryToken(CustomerSegment), useValue: segments },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();
    service = moduleRef.get(CustomerSegmentService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create/update — validated against the closed vocabulary before persisting', () => {
    it('rejects an unknown field before the segment is ever saved', async () => {
      await expect(
        service.create(TENANT, 'user-1', {
          name: 'Bad',
          match: 'ALL',
          rules: [
            {
              field: 'NOT_A_FIELD' as SegmentField,
              op: SegmentOperator.EQUALS,
            },
          ],
        }),
      ).rejects.toThrow(AppError);
      expect(segments.save).not.toHaveBeenCalled();
    });

    it('saves a valid segment stamped with the tenant and creator', async () => {
      segments.create.mockImplementation((v: unknown) => v);
      segments.save.mockImplementation((v: unknown) => Promise.resolve(v));
      const saved = await service.create(TENANT, 'user-1', {
        name: 'Active patients',
        match: 'ALL',
        rules: [
          { field: SegmentField.CUSTOMER_ACTIVE, op: SegmentOperator.IS_TRUE },
        ],
      });
      expect(segments.save).toHaveBeenCalled();
      expect((saved as { tenant: { id: string } }).tenant).toEqual({
        id: TENANT,
      });
    });
  });

  describe('preview — side-effect-free', () => {
    it('returns count, sample, consentEligibleCount and a point-in-time evaluatedAt', async () => {
      (dataSource.query as jest.Mock)
        .mockResolvedValueOnce([{ c: 42 }]) // count
        .mockResolvedValueOnce([{ c: 10 }]) // consentEligibleCount
        .mockResolvedValueOnce([
          { id: 'c1', fullName: 'A', lastAppointmentAt: null },
        ]); // sample

      const result = await service.preview(
        TENANT,
        [{ field: SegmentField.CUSTOMER_ACTIVE, op: SegmentOperator.IS_TRUE }],
        'ALL',
      );

      expect(result.count).toBe(42);
      expect(result.consentEligibleCount).toBe(10);
      expect(result.sample).toHaveLength(1);
      expect(new Date(result.evaluatedAt).toString()).not.toBe('Invalid Date');
      expect(segments.save).not.toHaveBeenCalled();
    });

    it('never persists or dispatches anything — 3 read-only queries, no repository writes', async () => {
      (dataSource.query as jest.Mock)
        .mockResolvedValueOnce([{ c: 0 }])
        .mockResolvedValueOnce([{ c: 0 }])
        .mockResolvedValueOnce([]);
      await service.preview(TENANT, [], 'ALL');
      expect(dataSource.query).toHaveBeenCalledTimes(3);
      expect(segments.save).not.toHaveBeenCalled();
      expect(segments.create).not.toHaveBeenCalled();
    });
  });

  describe('resolve — keyset pagination', () => {
    it('passes the cursor as the trailing bound parameter and returns nextCursor only on a full page', async () => {
      segments.findOne.mockResolvedValueOnce({
        id: 'seg-1',
        rules: [
          { field: SegmentField.CUSTOMER_ACTIVE, op: SegmentOperator.IS_TRUE },
        ],
        match: 'ALL',
      });
      (dataSource.query as jest.Mock).mockResolvedValueOnce([
        { id: 'c1' },
        { id: 'c2' },
      ]);

      const page = await service.resolve(TENANT, 'seg-1', 'c0', 2);

      expect(page.customerIds).toEqual(['c1', 'c2']);
      expect(page.nextCursor).toBe('c2');
      const [, params] = (dataSource.query as jest.Mock).mock.calls[0];
      expect(params[params.length - 1]).toBe('c0');
    });

    it('returns nextCursor=null when the page is short (exhausted)', async () => {
      segments.findOne.mockResolvedValueOnce({
        id: 'seg-1',
        rules: [],
        match: 'ALL',
      });
      (dataSource.query as jest.Mock).mockResolvedValueOnce([{ id: 'c1' }]);

      const page = await service.resolve(TENANT, 'seg-1', null, 500);
      expect(page.nextCursor).toBeNull();
    });

    it('throws 404 for a segment id belonging to another tenant (cross-tenant non-matching)', async () => {
      segments.findOne.mockResolvedValueOnce(null);
      await expect(
        service.resolve(TENANT, 'foreign-seg', null),
      ).rejects.toThrow(AppError);
    });
  });

  it("findOne 404s for another tenant's segment", async () => {
    segments.findOne.mockResolvedValueOnce(null);
    await expect(service.findOne(TENANT, 'foreign')).rejects.toThrow(AppError);
  });

  it(
    "editing a segment can never alter a completed campaign run's recipients — " +
      'this service has no reference to campaign_recipients at all (T122, FR-S011)',
    () => {
      const source = fs.readFileSync(
        path.join(__dirname, 'customer-segment.service.ts'),
        'utf8',
      );
      expect(source).not.toContain('campaign_recipients');
      expect(source).not.toContain('CampaignRecipient');
    },
  );

  describe('campaign audience - segment and CRM-tag filter', () => {
    const TAG_A = '11111111-1111-4111-8111-111111111111';
    const TAG_B = '22222222-2222-4222-8222-222222222222';
    const q = () => dataSource.query as jest.Mock;

    describe('assertTagsBelongToTenant', () => {
      it('is a no-op (and runs no query) when no tags are selected', async () => {
        await service.assertTagsBelongToTenant(TENANT, []);
        expect(q()).not.toHaveBeenCalled();
      });

      it('passes when every distinct id is a tag of the tenant, scoping the lookup by tenant', async () => {
        q().mockResolvedValueOnce([{ id: TAG_A }, { id: TAG_B }]);
        await service.assertTagsBelongToTenant(TENANT, [TAG_A, TAG_B, TAG_A]);
        const [sql, params] = q().mock.calls[0];
        expect(sql).toContain('"tenantId" = $1');
        expect(params).toEqual([TENANT, [TAG_A, TAG_B]]);
      });

      it('rejects with 422 when any id is not a tag of the tenant', async () => {
        q().mockResolvedValueOnce([{ id: TAG_A }]);
        await expect(
          service.assertTagsBelongToTenant(TENANT, [TAG_A, TAG_B]),
        ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
      });
    });

    describe('previewAudience', () => {
      it('validates the tags, computes counts on the server and returns one page of id + name only', async () => {
        q()
          .mockResolvedValueOnce([{ id: TAG_A }]) // tag ownership
          .mockResolvedValueOnce([{ c: 12, e: 9 }]) // counts
          .mockResolvedValueOnce([{ id: 'c1', fullName: 'Ann' }]); // sample
        const res = await service.previewAudience(
          TENANT,
          { tagIds: [TAG_A], tagMatch: 'ANY' },
          2,
          5,
        );
        expect(res).toMatchObject({
          count: 12,
          consentEligibleCount: 9,
          page: 2,
          limit: 5,
          sample: [{ id: 'c1', fullName: 'Ann' }],
        });
        const sampleSql = q().mock.calls[2][0] as string;
        expect(sampleSql).toContain('LIMIT 5 OFFSET 5');
        expect(sampleSql).not.toMatch(/phone|email/i);
      });

      it('clamps page / limit to the safe range (no unbounded sample)', async () => {
        q()
          .mockResolvedValueOnce([{ c: 0, e: 0 }])
          .mockResolvedValueOnce([]);
        const res = await service.previewAudience(TENANT, {}, 0, 100000);
        expect(res.page).toBe(1);
        expect(res.limit).toBe(50);
      });

      it('rejects a foreign tag before running any count query', async () => {
        q().mockResolvedValueOnce([]); // ownership lookup finds nothing
        await expect(
          service.previewAudience(TENANT, { tagIds: [TAG_A] }, 1, 10),
        ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
        expect(q()).toHaveBeenCalledTimes(1);
      });

      it('puts the saved segment rules in front of the tag filter (tenant-scoped lookup)', async () => {
        segments.findOne.mockResolvedValueOnce({
          id: 'seg-1',
          rules: [
            {
              field: SegmentField.CUSTOMER_ACTIVE,
              op: SegmentOperator.IS_TRUE,
            },
          ],
          match: 'ALL',
        });
        q()
          .mockResolvedValueOnce([{ id: TAG_A }])
          .mockResolvedValueOnce([{ c: 1, e: 1 }])
          .mockResolvedValueOnce([]);
        await service.previewAudience(
          TENANT,
          { segmentId: 'seg-1', tagIds: [TAG_A] },
          1,
          10,
        );
        expect(segments.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 'seg-1',
              tenant: { id: TENANT },
            }),
          }),
        );
        const countSql = q().mock.calls[1][0] as string;
        expect(countSql).toContain('c.is_active = $2');
        expect(countSql).toContain('ANY($3::uuid[])');
      });
    });

    describe('countAudience / resolveAudience', () => {
      it('countAudience returns the live count', async () => {
        q().mockResolvedValueOnce([{ c: 7 }]);
        expect(
          await service.countAudience(TENANT, {
            tagIds: [TAG_A, TAG_B],
            tagMatch: 'ALL',
          }),
        ).toBe(7);
        const [sql, params] = q().mock.calls[0];
        expect(sql).toContain('= $3'); // ALL: held-tag count vs number selected
        expect(params).toEqual([TENANT, [TAG_A, TAG_B], 2]);
      });

      it('resolveAudience is keyset-paginated: cursor is the trailing parameter, nextCursor only on a full page', async () => {
        q().mockResolvedValueOnce([{ id: 'c1' }, { id: 'c2' }]);
        const page = await service.resolveAudience(
          TENANT,
          { tagIds: [TAG_A] },
          'c0',
          2,
        );
        expect(page).toEqual({ customerIds: ['c1', 'c2'], nextCursor: 'c2' });
        const [sql, params] = q().mock.calls[0];
        expect(sql).toContain('ORDER BY c.id ASC LIMIT 2');
        expect(params[params.length - 1]).toBe('c0');

        q().mockResolvedValueOnce([{ id: 'c3' }]);
        const last = await service.resolveAudience(
          TENANT,
          { tagIds: [TAG_A] },
          'c2',
          2,
        );
        expect(last.nextCursor).toBeNull();
      });

      it('with no tags and no segment it is just tenant + soft-delete (the legacy everyone shape)', async () => {
        q().mockResolvedValueOnce([]);
        await service.resolveAudience(TENANT, {}, null, 500);
        const [sql, params] = q().mock.calls[0];
        expect(sql).toContain('c."tenantId" = $1 AND c.deleted_at IS NULL');
        expect(sql).not.toContain('customer_tag_relations');
        expect(params).toEqual([TENANT]);
      });
    });
  });
});
