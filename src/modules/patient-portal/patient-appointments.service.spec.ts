import { HttpStatus } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';
import {
  decodeCursor,
  encodeCursor,
  PatientAppointmentsService,
} from './patient-appointments.service';

/**
 * Spec 022 (T050, T051) — "my appointments". The SQL itself runs against Postgres in
 * `test/integration/patient-appointments.int-spec.ts`; this pins the rules around it: the
 * portal flag, 404 for anything not reached through the patient's own links, display eligibility,
 * the unclaimed (household number) case, delegation to the shared action core, and claiming.
 */
describe('PatientAppointmentsService', () => {
  const ME = { id: 'pat-1', sid: 'sid-1' };
  const APPT = '11111111-1111-4111-8111-111111111111';
  const DEP = '22222222-2222-4222-8222-222222222222';
  const future = (h: number) => new Date(Date.now() + h * 3600_000);

  const row = (over: Record<string, unknown> = {}) => ({
    id: APPT,
    tenantId: 'clinic-a',
    start_at: future(72),
    end_at: future(73),
    status: 'CONFIRMED',
    payment_status: 'UNPAID',
    total_amount: '150.00',
    currency: 'SAR',
    timezone: 'Asia/Riyadh',
    clinic_name: 'Noor Dental',
    clinic_slug: 'noor-dental',
    clinic_logo: null,
    branch_name: 'Olaya',
    city_ar: 'الرياض',
    city_en: 'Riyadh',
    doctor_name: 'Dr. Amal',
    doctor_slug: 'dr-amal',
    relationship: 'SELF',
    dependent_id: null,
    dependent_name: null,
    link_id: 'link-1',
    ...over,
  });

  function build(
    opts: {
      rows?: unknown[];
      portal?: boolean;
      reviews?: boolean;
      em?: Record<string, jest.Mock>;
    } = {},
  ) {
    const rows = opts.rows ?? [row()];
    const em = opts.em ?? { query: jest.fn().mockResolvedValue([]) };
    const dataSource = {
      query: jest.fn(async (sql: string, _params?: unknown[]) =>
        sql.includes('"appointment_services"')
          ? [{ appointmentId: APPT, name: 'Cleaning' }]
          : rows,
      ),
      transaction: jest.fn(async (fn: (e: unknown) => unknown) => fn(em)),
    };
    const entity = {
      id: APPT,
      start_at: future(72),
      branch: { timezone: 'Asia/Riyadh' },
    };
    const appointments = { findOne: jest.fn().mockResolvedValue(entity) };
    const cancellation = {
      describeCancelEligibility: jest.fn().mockResolvedValue({ allowed: true }),
      cancelAsPatient: jest
        .fn()
        .mockResolvedValue({ start_at: entity.start_at }),
    };
    const reschedule = {
      describeRescheduleEligibility: jest.fn().mockResolvedValue({
        allowed: false,
        blockedReason: 'DISABLED_BY_CLINIC',
      }),
      getAvailability: jest
        .fn()
        .mockResolvedValue({ timezone: 'Asia/Riyadh', slots: [] }),
      rescheduleAsPatient: jest
        .fn()
        .mockResolvedValue({ status: 'CONFIRMED', start_at: 's', end_at: 'e' }),
      refreshedAvailability: jest.fn().mockResolvedValue({
        timezone: 'Asia/Riyadh',
        slots: [{ startAt: 'fresh' }],
      }),
    };
    const paymentLinks = {
      findActiveForAppointment: jest
        .fn()
        .mockResolvedValue([{ link_token: 'tok' }]),
      payUrlFor: jest.fn().mockReturnValue('https://pay.example/tok'),
    };
    const config = {
      get: jest.fn((k: string) =>
        k === 'PATIENT_PORTAL_ENABLED'
          ? String(opts.portal ?? true)
          : undefined,
      ),
    };
    const access = {
      resolve: jest.fn().mockResolvedValue({ allowed: opts.reviews ?? true }),
    };
    const service = new PatientAppointmentsService(
      dataSource as never,
      appointments as never,
      cancellation as never,
      reschedule as never,
      paymentLinks as never,
      config as never,
      access as never,
    );
    return {
      service,
      dataSource,
      appointments,
      cancellation,
      reschedule,
      paymentLinks,
      em,
      entity,
    };
  }

  describe('the portal flag', () => {
    it('every route is a 404 while PATIENT_PORTAL_ENABLED is off', async () => {
      const { service, dataSource } = build({ portal: false });
      await expect(service.list(ME, {})).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(service.get(ME, APPT)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(service.cancel(ME, APPT)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('ownership (scenarios 6, 17)', () => {
    it("reads go through this patient's live links only", async () => {
      const { service, dataSource } = build();
      await service.get(ME, APPT);
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toContain('"patient_customer_links" l');
      expect(sql).toContain('l."patient_id" = $1 AND l."revoked_at" IS NULL');
      expect(params).toEqual([ME.id, APPT]);
    });

    it("another patient's (or an unknown) appointment is the same 404 on every route", async () => {
      const { service, cancellation, reschedule } = build({ rows: [] });
      for (const call of [
        () => service.get(ME, APPT),
        () => service.availability(ME, APPT, '2030-01-01', '2030-01-05'),
        () => service.cancel(ME, APPT),
        () => service.rescheduleTo(ME, APPT, '2030-01-01T07:00:00Z'),
        () => service.claim(ME, APPT),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
      }
      expect(cancellation.cancelAsPatient).not.toHaveBeenCalled();
      expect(reschedule.rescheduleAsPatient).not.toHaveBeenCalled();
    });

    it('a malformed id is a 404 without touching the database', async () => {
      const { service, dataSource } = build();
      await expect(service.get(ME, 'not-a-uuid')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it('upcoming: soonest first, services and display eligibility from the shared helpers', async () => {
      const { service, dataSource } = build();
      const out = await service.list(ME, { scope: 'upcoming' });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toMatch(/AND \(a\."end_at" > now\(\)/);
      expect(sql).toContain('ORDER BY a."start_at" ASC');
      expect(params).toEqual([
        ME.id,
        ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
        21,
      ]);
      expect(out.items[0]).toMatchObject({
        clinic: { name: 'Noor Dental', slug: 'noor-dental' },
        branch: { name: 'Olaya', city: { nameEn: 'Riyadh' } },
        services: [{ name: 'Cleaning' }],
        doctor: { name: 'Dr. Amal', slug: 'dr-amal' },
        subject: { type: 'SELF' },
        allowed: {
          cancel: true,
          reschedule: false,
          rebook: false,
          review: false,
        },
        blockedReason: 'DISABLED_BY_CLINIC',
      });
      expect(out.items[0]).not.toHaveProperty('notes');
      expect(out.nextCursor).toBeNull();
    });

    it('past: newest first; terminal appointments are explained without asking the clinic settings', async () => {
      const { service, dataSource, cancellation } = build({
        rows: [
          row({
            status: 'COMPLETED',
            start_at: future(-48),
            end_at: future(-47),
          }),
        ],
      });
      const out = await service.list(ME, { scope: 'past' });
      expect(dataSource.query.mock.calls[0][0]).toContain(
        'NOT (a."end_at" > now()',
      );
      expect(dataSource.query.mock.calls[0][0]).toContain(
        'ORDER BY a."start_at" DESC',
      );
      expect(out.items[0].blockedReason).toBe('TERMINAL_STATE');
      expect(out.items[0].allowed.rebook).toBe(true);
      expect(cancellation.describeCancelEligibility).not.toHaveBeenCalled();
    });

    it('pages with an opaque keyset cursor', async () => {
      const second = row({
        id: '33333333-3333-4333-8333-333333333333',
        start_at: future(96),
      });
      const { service, dataSource } = build({ rows: [row(), second] });
      const first = await service.list(ME, { limit: 1 });
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).toBe(
        encodeCursor({ startAt: first.items[0].startAt, id: APPT }),
      );

      dataSource.query.mockClear();
      await service.list(ME, { limit: 1, cursor: first.nextCursor! });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toContain(
        '(a."start_at", a."id") > ($3::timestamptz, $4::uuid)',
      );
      expect(params?.[3]).toBe(APPT);
    });

    it('rejects a forged cursor', () => {
      expect(() => decodeCursor('garbage')).toThrow(AppError);
      expect(
        decodeCursor(
          encodeCursor({ startAt: '2030-01-01T00:00:00.000Z', id: APPT }),
        ),
      ).toEqual({
        startAt: '2030-01-01T00:00:00.000Z',
        id: APPT,
      });
    });

    it("a family member's appointment names the dependant", async () => {
      const { service } = build({
        rows: [
          row({
            relationship: 'DEPENDENT',
            dependent_id: DEP,
            dependent_name: 'Omar',
          }),
        ],
      });
      const out = await service.list(ME, {});
      expect(out.items[0].subject).toEqual({
        type: 'DEPENDENT',
        dependentId: DEP,
        name: 'Omar',
      });
    });
  });

  describe('an appointment on a shared (household) number', () => {
    const unclaimed = () =>
      build({
        rows: [
          row({
            relationship: 'SAME_PHONE_UNCLAIMED',
            status: 'PENDING_PAYMENT',
          }),
        ],
      });

    it('shows metadata only and allows no action', async () => {
      const { service, paymentLinks } = unclaimed();
      const out = await service.get(ME, APPT);
      expect(out.subject).toEqual({ type: 'OTHER_ON_NUMBER' });
      expect(out.allowed).toEqual({
        cancel: false,
        reschedule: false,
        rebook: false,
        review: false,
      });
      expect(out.blockedReason).toBe('UNCLAIMED');
      expect(out.totalAmount).toBeNull();
      expect(out.payment).toEqual({});
      expect(paymentLinks.findActiveForAppointment).not.toHaveBeenCalled();
    });

    it('a forged cancel / reschedule / availability is a 403 UNCLAIMED', async () => {
      const { service, cancellation, reschedule } = unclaimed();
      for (const call of [
        () => service.cancel(ME, APPT),
        () => service.rescheduleTo(ME, APPT, '2030-01-01T07:00:00Z'),
        () => service.availability(ME, APPT, '2030-01-01', '2030-01-05'),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: ErrorCode.FORBIDDEN,
          publicContext: { blockedReason: 'UNCLAIMED' },
        });
      }
      expect(cancellation.cancelAsPatient).not.toHaveBeenCalled();
      expect(reschedule.rescheduleAsPatient).not.toHaveBeenCalled();
    });
  });

  describe('detail', () => {
    it("offers the active pay link for the patient's own unpaid appointment", async () => {
      const { service } = build({ rows: [row({ status: 'PENDING_PAYMENT' })] });
      const out = await service.get(ME, APPT);
      expect(out).toMatchObject({
        totalAmount: 150,
        currency: 'SAR',
        payment: { linkUrl: 'https://pay.example/tok' },
      });
    });

    it('no pay link once confirmed', async () => {
      const { service, paymentLinks } = build();
      expect((await service.get(ME, APPT)).payment).toEqual({});
      expect(paymentLinks.findActiveForAppointment).not.toHaveBeenCalled();
    });
  });

  describe('actions (scenario 7) delegate to the shared patient-action core', () => {
    it('cancel: tenant from the link row, the loaded appointment, no link consumed', async () => {
      const { service, cancellation, appointments, entity } = build();
      const out = await service.cancel(ME, APPT, 'travel');
      expect(appointments.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: APPT, tenant: { id: 'clinic-a' } },
        }),
      );
      expect(cancellation.cancelAsPatient).toHaveBeenCalledWith(
        'clinic-a',
        entity,
        'travel',
      );
      expect(out.status).toBe('CANCELLED');
    });

    it('availability comes from the same engine for the same branch and doctor', async () => {
      const { service, reschedule, entity } = build();
      await service.availability(ME, APPT, '2030-01-01', '2030-01-05');
      expect(reschedule.getAvailability).toHaveBeenCalledWith(
        'clinic-a',
        entity,
        '2030-01-01',
        '2030-01-05',
      );
    });

    it('reschedule: a time taken meanwhile is a 409 carrying fresh times', async () => {
      const { service, reschedule } = build();
      reschedule.rescheduleAsPatient.mockRejectedValue(
        new AppError(ErrorCode.CONFLICT, {
          message: 'taken',
          status: HttpStatus.CONFLICT,
        }),
      );
      await expect(
        service.rescheduleTo(ME, APPT, '2030-01-01T07:00:00Z'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { slots: [{ startAt: 'fresh' }] },
      });
    });

    it('reschedule: other refusals pass through untouched', async () => {
      const { service, reschedule } = build();
      reschedule.rescheduleAsPatient.mockRejectedValue(
        new AppError(ErrorCode.FORBIDDEN, {
          message: 'off',
          publicContext: { blockedReason: 'DISABLED_BY_CLINIC' },
        }),
      );
      await expect(service.rescheduleTo(ME, APPT, 'x')).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
      });
      expect(reschedule.refreshedAvailability).not.toHaveBeenCalled();
    });
  });

  describe('claim', () => {
    const emWith = (...results: unknown[]) => {
      const query = jest.fn();
      query.mockResolvedValueOnce([]); // advisory lock
      for (const r of results) query.mockResolvedValueOnce(r);
      return { query };
    };

    it("becomes the patient's own record when the account has none at that clinic", async () => {
      const em = emWith([], [[], 1]);
      const { service } = build({
        rows: [row({ relationship: 'SAME_PHONE_UNCLAIMED' })],
        em,
      });
      await service.claim(ME, APPT);
      expect(em.query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
      expect(em.query.mock.calls[2][0]).toContain(
        `"relationship" = 'SELF', "link_source" = 'PATIENT_CLAIM'`,
      );
      expect(em.query.mock.calls[2][1]).toEqual(['link-1', ME.id]);
    });

    it('refuses a second SELF record at the same clinic', async () => {
      const em = emWith([{ '?column?': 1 }]);
      const { service } = build({
        rows: [row({ relationship: 'SAME_PHONE_UNCLAIMED' })],
        em,
      });
      await expect(service.claim(ME, APPT)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'SELF_ALREADY_LINKED' },
      });
    });

    it("as a family member: only one of this patient's own dependants", async () => {
      const em = emWith([]);
      const { service } = build({
        rows: [row({ relationship: 'SAME_PHONE_UNCLAIMED' })],
        em,
      });
      await expect(service.claim(ME, APPT, DEP)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(em.query.mock.calls[1][1]).toEqual([DEP, ME.id]);
    });

    it('as a family member: records the dependant', async () => {
      const em = emWith([{ '?column?': 1 }], [[], 1]);
      const { service } = build({
        rows: [row({ relationship: 'SAME_PHONE_UNCLAIMED' })],
        em,
      });
      await service.claim(ME, APPT, DEP);
      expect(em.query.mock.calls[2][0]).toContain(
        `"relationship" = 'DEPENDENT'`,
      );
      expect(em.query.mock.calls[2][1]).toEqual(['link-1', ME.id, DEP]);
    });

    it('an already-claimed appointment is a 409', async () => {
      const { service, dataSource } = build();
      await expect(service.claim(ME, APPT)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'ALREADY_CLAIMED' },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });
  describe('review eligibility (T061, display only)', () => {
    const done = (over: Record<string, unknown> = {}) =>
      row({
        status: 'COMPLETED',
        start_at: future(-49),
        end_at: future(-48),
        completed_at: future(-48),
        review_id: null,
        my_review_id: null,
        my_review_status: null,
        ...over,
      });

    it('a completed visit of mine can be reviewed once, while the clinic takes reviews', async () => {
      const { service } = build({ rows: [done()] });
      const [item] = (await service.list(ME, { scope: 'past' })).items;
      expect(item.allowed.review).toBe(true);
      expect(item.allowed.rebook).toBe(true);
      expect(item.allowed.cancel).toBe(false);
      expect(item.review).toBeNull();
    });

    it('not after a review exists, and my own review is shown', async () => {
      const { service } = build({
        rows: [
          done({
            review_id: 'rev-1',
            my_review_id: 'rev-1',
            my_review_status: 'PUBLISHED',
          }),
        ],
      });
      const [item] = (await service.list(ME, { scope: 'past' })).items;
      expect(item.allowed.review).toBe(false);
      expect(item.review).toEqual({ id: 'rev-1', status: 'PUBLISHED' });
    });

    it('not 90 days after the visit, not for a cancelled one, not when the plan has no reviews', async () => {
      const old = build({ rows: [done({ completed_at: future(-24 * 91) })] });
      expect(
        (await old.service.list(ME, { scope: 'past' })).items[0].allowed.review,
      ).toBe(false);
      const cancelled = build({ rows: [done({ status: 'CANCELLED' })] });
      expect(
        (await cancelled.service.list(ME, { scope: 'past' })).items[0].allowed
          .review,
      ).toBe(false);
      const off = build({ rows: [done()], reviews: false });
      expect(
        (await off.service.list(ME, { scope: 'past' })).items[0].allowed.review,
      ).toBe(false);
    });

    it('never on an unclaimed (household number) record', async () => {
      const { service } = build({
        rows: [done({ relationship: 'SAME_PHONE_UNCLAIMED' })],
      });
      const [item] = (await service.list(ME, { scope: 'past' })).items;
      expect(item.allowed.review).toBe(false);
    });
  });
});
