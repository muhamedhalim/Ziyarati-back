import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { WhatsappAiHoursService } from './whatsapp-ai-hours.service';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { WorkingHour } from '../../entities/Staff/WorkingHour';
import { Holiday } from '../../entities/Calendar&Appointments/Holiday';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

// Sunday 2026-01-04 10:00 in Riyadh.
const AT = new Date('2026-01-04T10:00:00+03:00');
const wh = (branch: string, day: number, s: string, e: string) => ({
  id: `${branch}-${day}`,
  branch: { id: branch },
  day_of_week: day,
  start_time: s,
  end_time: e,
  is_closed: false,
});

describe('WhatsappAiHoursService', () => {
  let svc: WhatsappAiHoursService;
  let hours: MockRepository;
  let branches: MockRepository;
  let holidays: MockRepository;

  beforeEach(async () => {
    hours = createMockRepository();
    branches = createMockRepository();
    holidays = createMockRepository();
    holidays.find.mockResolvedValue([]);
    const m = await Test.createTestingModule({
      providers: [
        WhatsappAiHoursService,
        { provide: getRepositoryToken(WorkingHour), useValue: hours },
        { provide: getRepositoryToken(Branch), useValue: branches },
        { provide: getRepositoryToken(Holiday), useValue: holidays },
      ],
    }).compile();
    svc = m.get(WhatsappAiHoursService);
  });

  it('scopes both reads to the tenant, and to active branches', async () => {
    branches.find.mockResolvedValue([{ id: 'b1', timezone: 'Asia/Riyadh' }]);
    hours.find.mockResolvedValue([]);

    await svc.isOpen('t1', null, AT);

    expect(branches.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenant: { id: 't1' },
          is_active: true,
        }),
      }),
    );
    expect(hours.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenant: { id: 't1' } }),
      }),
    );
  });

  it('a given branch is looked up within the tenant, so a foreign branch id finds nothing → not applicable', async () => {
    branches.find.mockResolvedValue([]);

    expect(await svc.isOpen('t1', 'foreign-branch', AT)).toBeNull();
    expect(branches.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'foreign-branch',
          tenant: { id: 't1' },
        }),
      }),
    );
    expect(hours.find).not.toHaveBeenCalled();
  });

  it('whole clinic: open when ANY branch is open', async () => {
    branches.find.mockResolvedValue([
      { id: 'b1', timezone: 'Asia/Riyadh' },
      { id: 'b2', timezone: 'Asia/Riyadh' },
    ]);
    hours.find.mockResolvedValue([
      wh('b1', 0, '18:00', '22:00'), // closed now
      wh('b2', 0, '09:00', '12:00'), // open now
    ]);

    expect(await svc.isOpen('t1', null, AT)).toBe(true);
  });

  it('whole clinic: closed when every configured branch is closed', async () => {
    branches.find.mockResolvedValue([{ id: 'b1', timezone: 'Asia/Riyadh' }]);
    hours.find.mockResolvedValue([wh('b1', 0, '18:00', '22:00')]);

    expect(await svc.isOpen('t1', null, AT)).toBe(false);
  });

  it('a branch with no hours does not count as closed: it is skipped, and with none configured anywhere the answer is null', async () => {
    branches.find.mockResolvedValue([
      { id: 'b1', timezone: 'Asia/Riyadh' },
      { id: 'b2', timezone: 'Asia/Riyadh' },
    ]);
    hours.find.mockResolvedValue([]);
    expect(await svc.isOpen('t1', null, AT)).toBeNull();

    hours.find.mockResolvedValue([wh('b2', 0, '09:00', '12:00')]);
    expect(await svc.isOpen('t1', null, AT)).toBe(true);
  });

  it("uses each branch's own timezone", async () => {
    // 10:00 Riyadh = 07:00 UTC: a UTC branch with a 09:00–12:00 window is still closed.
    branches.find.mockResolvedValue([{ id: 'b1', timezone: 'UTC' }]);
    hours.find.mockResolvedValue([wh('b1', 0, '09:00', '12:00')]);

    expect(await svc.isOpen('t1', 'b1', AT)).toBe(false);
  });

  describe('holidays (same rule as booking)', () => {
    beforeEach(() => {
      branches.find.mockResolvedValue([
        { id: 'b1', timezone: 'Asia/Riyadh' },
        { id: 'b2', timezone: 'Asia/Riyadh' },
      ]);
      hours.find.mockResolvedValue([
        wh('b1', 0, '09:00', '17:00'),
        wh('b2', 0, '09:00', '17:00'),
      ]);
    });

    it('a clinic-wide holiday closes every branch, inside its hours', async () => {
      holidays.find.mockResolvedValue([
        { id: 'h', date: '2026-01-04', is_recurring: false, branch: null },
      ]);
      expect(await svc.isOpen('t1', null, AT)).toBe(false);
      expect(await svc.isOpen('t1', 'b1', AT)).toBe(false);
    });

    it('a branch holiday closes only that branch; the clinic stays open through the other one', async () => {
      holidays.find.mockResolvedValue([
        {
          id: 'h',
          date: '2026-01-04',
          is_recurring: false,
          branch: { id: 'b1' },
        },
      ]);
      expect(await svc.isOpen('t1', null, AT)).toBe(true);
      branches.find.mockResolvedValue([{ id: 'b1', timezone: 'Asia/Riyadh' }]);
      expect(await svc.isOpen('t1', 'b1', AT)).toBe(false);
    });

    it('a recurring holiday matches the same month/day in a later year', async () => {
      holidays.find.mockResolvedValue([
        { id: 'h', date: '2020-01-04', is_recurring: true, branch: null },
      ]);
      expect(await svc.isOpen('t1', null, AT)).toBe(false);
    });

    it('a holiday on another day changes nothing', async () => {
      holidays.find.mockResolvedValue([
        { id: 'h', date: '2026-01-05', is_recurring: false, branch: null },
      ]);
      expect(await svc.isOpen('t1', null, AT)).toBe(true);
    });

    it('reads holidays tenant-scoped', async () => {
      await svc.isOpen('t1', null, AT);
      expect(holidays.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenant: { id: 't1' } }),
        }),
      );
    });

    it('a clinic with NO hours stays not-applicable on a holiday', async () => {
      hours.find.mockResolvedValue([]);
      holidays.find.mockResolvedValue([
        { id: 'h', date: '2026-01-04', is_recurring: false, branch: null },
      ]);
      expect(await svc.isOpen('t1', null, AT)).toBeNull();
    });
  });

  describe('wasOpenBetween (one after-hours reply per closed period)', () => {
    beforeEach(() => {
      branches.find.mockResolvedValue([{ id: 'b1', timezone: 'Asia/Riyadh' }]);
      // Sunday 09:00–17:00 and Monday 09:00–17:00.
      hours.find.mockResolvedValue([
        wh('b1', 0, '09:00', '17:00'),
        wh('b1', 1, '09:00', '17:00'),
      ]);
    });
    const at = (iso: string) => new Date(`${iso}+03:00`);

    it('false inside one closed stretch (Sunday 18:00 → 23:00)', async () => {
      expect(
        await svc.wasOpenBetween(
          't1',
          null,
          at('2026-01-04T18:00:00'),
          at('2026-01-04T23:00:00'),
        ),
      ).toBe(false);
    });

    it('true across an opening (Sunday 18:00 → Monday 18:00), reading the facts ONCE', async () => {
      expect(
        await svc.wasOpenBetween(
          't1',
          null,
          at('2026-01-04T18:00:00'),
          at('2026-01-05T18:00:00'),
        ),
      ).toBe(true);
      expect(branches.find).toHaveBeenCalledTimes(1);
      expect(hours.find).toHaveBeenCalledTimes(1);
    });

    it('a holiday keeps the stretch closed (Monday is a holiday)', async () => {
      holidays.find.mockResolvedValue([
        { id: 'h', date: '2026-01-05', is_recurring: false, branch: null },
      ]);
      expect(
        await svc.wasOpenBetween(
          't1',
          null,
          at('2026-01-04T18:00:00'),
          at('2026-01-05T23:00:00'),
        ),
      ).toBe(false);
    });

    it('null without hours; true for a span over 7 days without sampling', async () => {
      hours.find.mockResolvedValue([]);
      expect(
        await svc.wasOpenBetween(
          't1',
          null,
          at('2026-01-04T18:00:00'),
          at('2026-01-04T23:00:00'),
        ),
      ).toBeNull();
      hours.find.mockResolvedValue([wh('b1', 0, '09:00', '10:00')]);
      expect(
        await svc.wasOpenBetween(
          't1',
          null,
          at('2025-12-01T18:00:00'),
          at('2026-01-04T23:00:00'),
        ),
      ).toBe(true);
    });
  });

  it('propagates a read failure (the policy turns it into POLICY_READ_FAILED)', async () => {
    branches.find.mockRejectedValue(new Error('db'));
    await expect(svc.isOpen('t1', null, AT)).rejects.toThrow('db');
  });
});
