import { AppError, ErrorCode } from '../../common/errors';
import { AvailabilityService } from './availability.service';

/**
 * Spec 022 (T040) — "any available doctor". The per-doctor rules (hours, holidays, time off,
 * blocked periods, appointments, durations) are `publicWindows` / `assertBookable`, covered by
 * their own specs; these pin what the union and the assignment add on top of them.
 */
describe('AvailabilityService — any available doctor (spec 022, T040)', () => {
  const TENANT = 't1';
  const BRANCH = 'b1';

  function build() {
    const appointments = { query: jest.fn().mockResolvedValue([]) };
    const refs = {
      getBranch: jest.fn().mockResolvedValue({ timezone: 'Asia/Riyadh' }),
    };
    const service = new AvailabilityService(
      appointments as never,
      {} as never,
      refs as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, appointments, refs };
  }

  describe('publicWindowsAnyStaff', () => {
    const shift = (startAt: string, endAt: string) => ({
      startAt,
      endAt,
      windows: [{ startAt, endAt }],
    });

    it('unions the doctors one after another, de-duplicates equal slots and sorts by time', async () => {
      const { service } = build();
      const order: string[] = [];
      const one = jest
        .spyOn(service, 'publicWindows')
        .mockImplementation(async (_t, p) => {
          order.push(p.staffId);
          return p.staffId === 'd1'
            ? {
                timezone: 'Asia/Riyadh',
                shifts: [
                  shift('2026-09-01T06:00:00.000Z', '2026-09-01T10:00:00.000Z'),
                ],
                windows: [
                  {
                    startAt: '2026-09-01T07:30:00.000Z',
                    endAt: '2026-09-01T08:00:00.000Z',
                  },
                  {
                    startAt: '2026-09-01T07:00:00.000Z',
                    endAt: '2026-09-01T07:30:00.000Z',
                  },
                ],
              }
            : {
                timezone: 'Asia/Riyadh',
                shifts: [
                  shift('2026-09-01T09:00:00.000Z', '2026-09-01T12:00:00.000Z'),
                  shift('2026-09-01T15:00:00.000Z', '2026-09-01T17:00:00.000Z'),
                ],
                windows: [
                  // the same instant spelled with an offset — still one slot
                  {
                    startAt: '2026-09-01T10:00:00+03:00',
                    endAt: '2026-09-01T10:30:00+03:00',
                  },
                  {
                    startAt: '2026-09-01T06:30:00.000Z',
                    endAt: '2026-09-01T07:00:00.000Z',
                  },
                ],
              };
        });

      const out = await service.publicWindowsAnyStaff(TENANT, {
        branchId: BRANCH,
        staffIds: ['d1', 'd2'],
        fromDate: '2026-09-01',
        toDate: '2026-09-01',
        slotMinutes: 30,
      });

      expect(order).toEqual(['d1', 'd2']);
      expect(one).toHaveBeenCalledWith(TENANT, {
        branchId: BRANCH,
        staffId: 'd1',
        fromDate: '2026-09-01',
        toDate: '2026-09-01',
        slotMinutes: 30,
      });
      expect(out.timezone).toBe('Asia/Riyadh');
      expect(out.windows.map((w) => new Date(w.startAt).toISOString())).toEqual(
        [
          '2026-09-01T06:30:00.000Z',
          '2026-09-01T07:00:00.000Z',
          '2026-09-01T07:30:00.000Z',
        ],
      );
      // Two doctors' overlapping shifts are one working period, not two.
      expect(out.shifts).toEqual([
        shift('2026-09-01T06:00:00.000Z', '2026-09-01T12:00:00.000Z'),
        shift('2026-09-01T15:00:00.000Z', '2026-09-01T17:00:00.000Z'),
      ]);
      // Never a doctor in the anonymous shape.
      for (const w of out.windows)
        expect(Object.keys(w).sort()).toEqual(['endAt', 'startAt']);
    });

    it('no eligible doctor → no slots, in the branch timezone', async () => {
      const { service, refs } = build();
      refs.getBranch.mockResolvedValue({ timezone: 'Asia/Dubai' });
      const one = jest.spyOn(service, 'publicWindows');
      await expect(
        service.publicWindowsAnyStaff(TENANT, {
          branchId: BRANCH,
          staffIds: [],
          fromDate: '2026-09-01',
          toDate: '2026-09-02',
        }),
      ).resolves.toEqual({ timezone: 'Asia/Dubai', windows: [], shifts: [] });
      expect(one).not.toHaveBeenCalled();
    });
  });

  describe('pickStaffForWindow', () => {
    const start = new Date('2026-09-01T07:00:00.000Z');
    const end = new Date('2026-09-01T07:30:00.000Z');
    const busy = () =>
      new AppError(ErrorCode.STAFF_NOT_AVAILABLE, { message: 'busy' });

    it('prefers the doctor with the fewest appointments that day, then the lower id', async () => {
      const { service, appointments } = build();
      appointments.query.mockResolvedValue([
        { staff_id: 'a', n: '3' },
        { staff_id: 'c', n: '1' },
      ]);
      const tried: string[] = [];
      jest
        .spyOn(service, 'assertBookable')
        .mockImplementation(async (_t, _b, staffId) => {
          tried.push(staffId);
        });

      await expect(
        service.pickStaffForWindow(TENANT, BRANCH, ['a', 'c', 'b'], start, end),
      ).resolves.toBe('b');
      // b has 0 appointments, c has 1, a has 3.
      expect(tried).toEqual(['b']);
    });

    it('skips doctors who cannot take the time and checks with the public channel rule', async () => {
      const { service } = build();
      const assert = jest
        .spyOn(service, 'assertBookable')
        .mockImplementation(async (_t, _b, staffId) => {
          if (staffId !== 'c') throw busy();
        });

      await expect(
        service.pickStaffForWindow(TENANT, BRANCH, ['a', 'b', 'c'], start, end),
      ).resolves.toBe('c');
      expect(assert).toHaveBeenCalledTimes(3);
      expect(assert).toHaveBeenCalledWith(TENANT, BRANCH, 'a', start, end, {
        requirePositiveAvailability: true,
      });
    });

    it('returns null when nobody is free, and rethrows anything that is not "not available"', async () => {
      const { service } = build();
      const assert = jest
        .spyOn(service, 'assertBookable')
        .mockRejectedValue(busy());
      await expect(
        service.pickStaffForWindow(TENANT, BRANCH, ['a', 'b'], start, end),
      ).resolves.toBeNull();

      assert.mockRejectedValue(new AppError(ErrorCode.NOT_FOUND));
      await expect(
        service.pickStaffForWindow(TENANT, BRANCH, ['a'], start, end),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('counts the load on the branch-local day, with bound parameters only', async () => {
      const { service, appointments } = build();
      jest.spyOn(service, 'assertBookable').mockResolvedValue(undefined);
      // 23:30 Riyadh on 1 Sept is 20:30Z — the local day is 1 Sept 00:00–24:00 (+03:00).
      await service.pickStaffForWindow(
        TENANT,
        BRANCH,
        ['a'],
        new Date('2026-09-01T20:30:00.000Z'),
        new Date('2026-09-01T20:45:00.000Z'),
      );
      const [sql, params] = appointments.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(sql).not.toContain('${');
      expect(params[0]).toBe(TENANT);
      expect(params[1]).toEqual(['a']);
      expect((params[3] as Date).toISOString()).toBe(
        '2026-08-31T21:00:00.000Z',
      );
      expect((params[4] as Date).toISOString()).toBe(
        '2026-09-01T21:00:00.000Z',
      );
    });

    it('nobody to choose from → null without touching the database', async () => {
      const { service, appointments } = build();
      await expect(
        service.pickStaffForWindow(TENANT, BRANCH, [], start, end),
      ).resolves.toBeNull();
      expect(appointments.query).not.toHaveBeenCalled();
    });
  });
});
