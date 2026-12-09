import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
  PLATFORM_TIME_ZONE,
  describeInstant,
  isPlatformTimeZone,
  parseInstantInZone,
  platformToday,
  resolveZone,
  zonedDayBoundsUtc,
  zonedHhmm,
} from './timezone.util';
import {
  toolLocalAppointmentTimes,
  toolLocalHhmm,
} from '../ai/tools/ai-tool-args';
import { NotificationVariableResolver } from '../notifications/notification-variable-resolver.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { CreateBranchDto } from '../tenant/dto/create-branch.dto';
import { CreateTenantDto } from '../tenant/dto/create-tenant.dto';
import { isValidTimezone as importableTimezone } from '../platform-sales/clinic-import.util';
import { DEFAULT_TENANT_TIMEZONE } from '../tenant/tenant-locale.defaults';
import { createMockRepository } from '../../../test/utils/mock-factories';

/**
 * Saudi time (Asia/Riyadh) end to end — the 2026-12 incident: a patient chose
 * 13/12/2026 12:56 PM and the confirmation said 09:56 AM.
 *
 * Every assertion here runs under several PROCESS time zones (the host a
 * backend or worker happens to run on), with a fixed clock: the answer must
 * never depend on the server's zone.
 */

/** 13/12/2026 12:56 Saudi == 09:56 UTC. */
const PICKED_WALL = '2026-12-13T12:56';
const PICKED_INSTANT = '2026-12-13T09:56:00.000Z';
const END_INSTANT = '2026-12-13T10:26:00.000Z'; // 30-minute service → 13:26

const HOST_ZONES = [
  'UTC',
  'Asia/Riyadh',
  'America/New_York',
  'Europe/London',
  'Pacific/Kiritimati', // UTC+14
  'Pacific/Pago_Pago', // UTC-11
];

function underHostZone(tz: string, fn: () => void | Promise<void>) {
  return async () => {
    const before = process.env.TZ;
    process.env.TZ = tz;
    try {
      await fn();
    } finally {
      process.env.TZ = before;
    }
  };
}

describe('Saudi time is the single business clock', () => {
  it('the platform zone is the IANA id, and the clinic/branch default is that same constant', () => {
    expect(PLATFORM_TIME_ZONE).toBe('Asia/Riyadh');
    expect(DEFAULT_TENANT_TIMEZONE).toBe(PLATFORM_TIME_ZONE);
    expect(resolveZone(undefined, null, '', 'Not/AZone')).toBe('Asia/Riyadh');
  });

  describe.each(HOST_ZONES)('process TZ=%s', (host) => {
    it(
      'selecting 12:56 PM stores 09:56Z and reads back as 12:56 PM (no shift, no double conversion)',
      underHostZone(host, () => {
        // Booking widget / dashboard send the wall clock (zone-less) or the
        // slot's ISO instant; both must be the same point in time.
        const fromWall = parseInstantInZone(PICKED_WALL, PLATFORM_TIME_ZONE);
        const fromOffset = parseInstantInZone(
          '2026-12-13T12:56:00+03:00',
          PLATFORM_TIME_ZONE,
        );
        const fromZ = parseInstantInZone(PICKED_INSTANT, PLATFORM_TIME_ZONE);
        expect(fromWall.toISOString()).toBe(PICKED_INSTANT);
        expect(fromOffset.toISOString()).toBe(PICKED_INSTANT);
        expect(fromZ.toISOString()).toBe(PICKED_INSTANT);

        // Re-parsing an already-converted instant is a no-op (the classic
        // double-conversion bug would move it again by three hours).
        const again = parseInstantInZone(
          fromWall.toISOString(),
          PLATFORM_TIME_ZONE,
        );
        expect(again.toISOString()).toBe(PICKED_INSTANT);

        // Stored → retrieved (timestamptz round-trips the instant) → shown.
        const shown = describeInstant(new Date(again.getTime()))!;
        expect(shown).toEqual({
          date: '2026-12-13',
          time: '12:56',
          time12: '12:56 PM',
          display: '13/12/2026 - 12:56 PM',
          timezone: 'Asia/Riyadh',
        });
        expect(zonedHhmm(again, undefined)).toBe('12:56');
      }),
    );

    it(
      'start and end are consistent with each other (30-minute service: 12:56 → 13:26)',
      underHostZone(host, () => {
        const t = toolLocalAppointmentTimes(
          PICKED_INSTANT,
          END_INSTANT,
          'Asia/Riyadh',
        );
        expect(t.localDate).toBe('2026-12-13');
        expect(t.localStartTime).toBe('12:56');
        expect(t.localStartTime12).toBe('12:56 PM');
        expect(t.localEndTime).toBe('13:26');
        expect(t.timezone).toBe('Asia/Riyadh');
        expect(t.timeNote).toMatch(/never read a time from them/);
      }),
    );

    it(
      'availability slot labels (search_public_availability localTime) are Saudi wall clock',
      underHostZone(host, () => {
        expect(toolLocalHhmm(PICKED_INSTANT, 'Asia/Riyadh')).toBe('12:56');
      }),
    );

    it(
      'day / month / year boundaries are Saudi calendar days',
      underHostZone(host, () => {
        // 21:30Z on 31 Dec is already 00:30 on 1 Jan in Riyadh.
        expect(describeInstant('2026-12-31T21:30:00Z')!.date).toBe(
          '2027-01-01',
        );
        expect(describeInstant('2026-12-31T20:59:00Z')!.display).toBe(
          '31/12/2026 - 11:59 PM',
        );
        expect(describeInstant('2026-02-28T21:00:00Z')!.date).toBe(
          '2026-03-01',
        );
        expect(describeInstant('2028-02-28T21:00:00Z')!.date).toBe(
          '2028-02-29',
        ); // leap year
        expect(describeInstant('2026-12-13T09:00:00Z')!.time12).toBe(
          '12:00 PM',
        );
        expect(describeInstant('2026-12-12T21:00:00Z')!.time12).toBe(
          '12:00 AM',
        );
        expect(platformToday(new Date('2026-12-31T21:00:00Z'))).toBe(
          '2027-01-01',
        );
        const { dayStart, dayEnd } = zonedDayBoundsUtc(
          '2027-01-01',
          'Asia/Riyadh',
        );
        expect(dayStart.toISOString()).toBe('2026-12-31T21:00:00.000Z');
        expect(dayEnd.toISOString()).toBe('2027-01-01T21:00:00.000Z');
      }),
    );

    it(
      'an existing (past) appointment instant is rendered, never moved',
      underHostZone(host, () => {
        const legacy = new Date('2026-01-01T09:00:00Z');
        const before = legacy.getTime();
        expect(describeInstant(legacy)!.display).toBe('01/01/2026 - 12:00 PM');
        expect(legacy.getTime()).toBe(before);
      }),
    );
  });
});

describe('notification time matches the appointment time (12:56 PM)', () => {
  async function resolverWith(appt: Record<string, unknown>) {
    const appointments = createMockRepository();
    const tenants = createMockRepository();
    tenants.findOne.mockResolvedValue({ id: 't1', name: 'Noor Clinic' });
    appointments.findOne.mockResolvedValue(appt);
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationVariableResolver,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        { provide: getRepositoryToken(Tenant), useValue: tenants },
      ],
    }).compile();
    return moduleRef.get(NotificationVariableResolver);
  }
  const template = {
    language: 'en_US',
    components: { components: [{ type: 'BODY', text: 'On {{1}} at {{2}}.' }] },
    variable_mapping: { '1': 'appointment_date', '2': 'appointment_time' },
  };
  const appt = (over: Record<string, unknown> = {}) => ({
    id: 'appt-1',
    start_at: new Date(PICKED_INSTANT),
    booked_timezone: 'Asia/Riyadh',
    branch: { name: 'Olaya', timezone: 'Asia/Riyadh' },
    staff: { user: { full_name: 'Dr. A' } },
    customer: { id: 'c1' },
    ...over,
  });

  it.each(HOST_ZONES)(
    'worker on TZ=%s sends 12:56 pm on 13 December 2026',
    async (host) => {
      await underHostZone(host, async () => {
        const resolver = await resolverWith(appt());
        const res = await resolver.resolve('t1', template as never, {
          customer: { id: 'c1', full_name: 'Sara' } as never,
          appointmentId: 'appt-1',
          supplied: {},
        });
        expect(String(res.variables['1'])).toMatch(/13 December 2026/);
        expect(String(res.variables['2']).toLowerCase()).toMatch(/12:56\s*pm/);
        expect(String(res.variables['2'])).not.toMatch(/9:56/);
      })();
    },
  );

  it('a legacy appointment with no booked-zone snapshot still renders in Saudi time', async () => {
    const resolver = await resolverWith(
      appt({
        booked_timezone: null,
        branch: { name: 'Olaya', timezone: null },
      }),
    );
    const res = await resolver.resolve('t1', template as never, {
      customer: { id: 'c1', full_name: 'Sara' } as never,
      appointmentId: 'appt-1',
      supplied: {},
    });
    expect(String(res.variables['2']).toLowerCase()).toMatch(/12:56\s*pm/);
  });
});

describe('no clinic or branch may be configured off Saudi time', () => {
  const errorsFor = (cls: new () => object, body: Record<string, unknown>) =>
    validateSync(plainToInstance(cls, body) as object).filter((e) =>
      ['timezone', 'defaultTimezone'].includes(e.property),
    );

  it('accepts only Asia/Riyadh for a branch', () => {
    expect(
      errorsFor(CreateBranchDto, { timezone: 'Asia/Riyadh' }),
    ).toHaveLength(0);
    for (const tz of [
      'UTC',
      'Africa/Cairo',
      'Etc/GMT-3',
      '+03:00',
      'asia/riyadh',
    ]) {
      const errs = errorsFor(CreateBranchDto, { timezone: tz });
      expect(errs).toHaveLength(1);
      expect(Object.values(errs[0].constraints ?? {}).join(' ')).toMatch(
        /Asia\/Riyadh/,
      );
    }
    // Omitted = default (Asia/Riyadh), not an error.
    expect(errorsFor(CreateBranchDto, {})).toHaveLength(0);
  });

  it('accepts only Asia/Riyadh as a clinic default', () => {
    expect(
      errorsFor(CreateTenantDto, { defaultTimezone: 'Asia/Riyadh' }),
    ).toHaveLength(0);
    expect(errorsFor(CreateTenantDto, { defaultTimezone: 'UTC' })).toHaveLength(
      1,
    );
  });

  it('the clinic Excel import refuses any other zone', () => {
    expect(importableTimezone('Asia/Riyadh')).toBe(true);
    expect(importableTimezone('UTC')).toBe(false);
    expect(importableTimezone('Africa/Cairo')).toBe(false);
    expect(isPlatformTimeZone('UTC')).toBe(false);
  });
});
