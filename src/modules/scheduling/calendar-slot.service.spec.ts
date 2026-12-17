import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { CalendarSlotService } from './calendar-slot.service';
import { SchedulingRefService } from './scheduling-ref.service';
import { CalendarSlot } from '../../entities/Calendar&Appointments/CalendarSlot';
import { ErrorCode } from '../../common/errors';
import {
  createMockEntityManager,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';

describe('CalendarSlotService', () => {
  let service: CalendarSlotService;
  let slots: MockRepository;
  let refs: {
    assertBranch: jest.Mock;
    assertStaff: jest.Mock;
    parseInstant: jest.Mock;
  };

  beforeEach(async () => {
    slots = createMockRepository();
    // Writes run in a locked transaction; route it back to the same mock repo.
    const manager = createMockEntityManager(new Map([[CalendarSlot, slots]]));
    (slots as unknown as { manager: unknown }).manager = {
      transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
    };
    refs = {
      assertBranch: jest.fn().mockResolvedValue(undefined),
      assertStaff: jest.fn().mockResolvedValue(undefined),
      parseInstant: jest.fn(
        async (_t: string, _b: string | undefined, v: string) => new Date(v),
      ),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CalendarSlotService,
        { provide: getRepositoryToken(CalendarSlot), useValue: slots },
        { provide: SchedulingRefService, useValue: refs },
      ],
    }).compile();
    service = moduleRef.get(CalendarSlotService);
  });

  afterEach(() => jest.clearAllMocks());

  const validDto = {
    branchId: 'b1',
    staffId: 's1',
    startTime: '2026-07-01T10:00:00Z',
    endTime: '2026-07-01T12:00:00Z',
  };

  it('creates a slot after validating branch + staff', async () => {
    slots.save.mockResolvedValueOnce({ id: 'sl1' });
    await service.create(TENANT, validDto as any);
    expect(refs.assertBranch).toHaveBeenCalledWith(TENANT, 'b1');
    expect(refs.assertStaff).toHaveBeenCalledWith(TENANT, 's1');
  });

  it('refuses a slot that overlaps another available slot (a repeated create)', async () => {
    slots.findOne.mockResolvedValueOnce({ id: 'existing' });
    await expect(service.create(TENANT, validDto as any)).rejects.toMatchObject(
      {
        code: ErrorCode.CONFLICT,
        publicContext: { conflictingSlotId: 'existing' },
      },
    );
    expect(slots.save).not.toHaveBeenCalled();
  });

  it('rejects an inverted time range with 422', async () => {
    await expect(
      service.create(TENANT, {
        ...validDto,
        startTime: validDto.endTime,
        endTime: validDto.startTime,
      } as any),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
  });

  it('enable / disable toggle availability', async () => {
    const slot = {
      id: 'sl1',
      is_available: false,
      staff: { id: 's1' },
      branch: { id: 'b1' },
    };
    slots.findOne.mockImplementation(async (q: any) =>
      q.where.id === 'sl1' ? slot : null,
    );
    slots.save.mockImplementation(async (s: any) => s);
    expect((await service.enable(TENANT, 'sl1')).is_available).toBe(true);
    expect((await service.disable(TENANT, 'sl1')).is_available).toBe(false);
  });

  it('get throws when the slot does not exist', async () => {
    slots.findOne.mockResolvedValueOnce(null);
    await expect(service.get(TENANT, 'x')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('removes a slot', async () => {
    slots.findOne.mockResolvedValueOnce({ id: 'sl1' });
    await expect(service.remove(TENANT, 'sl1')).resolves.toEqual({
      id: 'sl1',
      deleted: true,
    });
  });

  it('lists slots with filters', async () => {
    slots.findAndCount.mockResolvedValueOnce([[{ id: 'sl1' }], 1]);
    const res = await service.list(TENANT, {
      page: 1,
      limit: 10,
      branchId: 'b1',
      isAvailable: true,
    } as any);
    expect(res.total).toBe(1);
  });

  it('findCovering / findAvailableForDay query available slots', async () => {
    slots.find.mockResolvedValue([{ id: 'sl1' }]);
    await expect(
      service.findCovering(TENANT, 'b1', 's1', new Date(), new Date()),
    ).resolves.toHaveLength(1);
    await expect(
      service.findAvailableForDay(TENANT, 'b1', new Date(), new Date(), 's1'),
    ).resolves.toHaveLength(1);
  });
});
