import { IsNull } from 'typeorm';

import { PatientBookingService } from './patient-booking.service';

/**
 * Spec 022 (T041) — a verified patient confirms the step-by-step selection. The booking write is
 * `PublicBookingFlowService.confirmForSubject` (its own spec); this pins what the patient path
 * adds: the subject comes from the account, the name rule, and the account link.
 */
describe('PatientBookingService.confirm', () => {
  const ME = { id: 'pat-1', sid: 'sid-1' };
  const SESSION = {
    conversationId: 'conv-1',
    principal: {
      id: 'guest-1',
      tenantId: 'guest-tenant',
      roles: [],
      permissions: [],
      guest: true as const,
    },
  };
  const BOOKING = {
    appointmentId: 'appt-1',
    status: 'PENDING_PAYMENT',
    paymentStatus: 'UNPAID',
    startAt: new Date('2026-09-01T07:00:00Z'),
    endAt: new Date('2026-09-01T07:30:00Z'),
    timezone: 'Asia/Riyadh',
    totalAmount: 200,
    currency: 'SAR',
    hasInsurance: false,
  };

  const CHILD = {
    id: 'dep-1',
    fullName: 'Lina Ali',
    dateOfBirth: '2018-02-01',
    gender: 'female',
    nationalityCode: 'SA',
    nationalId: '1000000008',
    nationalIdType: 'NATIONAL_ID',
  };

  function build(patient: Record<string, unknown> | null) {
    const patients = {
      findOne: jest.fn().mockResolvedValue(patient),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const flow = {
      confirmForSubject: jest.fn().mockResolvedValue({
        booking: BOOKING,
        tenantId: 'clinic-a',
        customerId: 'cust-9',
      }),
    };
    const linking = {
      linkSelfBooking: jest.fn().mockResolvedValue(undefined),
      linkDependentBooking: jest.fn().mockResolvedValue(undefined),
    };
    const customers = {
      findOrCreateDependentCustomer: jest
        .fn()
        .mockResolvedValue({ id: 'cust-child' }),
    };
    const dependents = { bookable: jest.fn().mockResolvedValue(CHILD) };
    const service = new PatientBookingService(
      patients as never,
      flow as never,
      linking as never,
      customers as never,
      dependents as never,
    );
    return { service, patients, flow, linking, customers, dependents };
  }

  const ACTIVE = {
    id: 'pat-1',
    status: 'ACTIVE',
    phone_e164: '+966512345678',
    full_name: 'Sara Ali',
    email: 'sara@example.com',
  };

  it('books the selection for the account holder: account name, verified phone, account email', async () => {
    const { service, flow, linking, patients } = build(ACTIVE);

    const out = await service.confirm(ME, SESSION, {
      subject: { type: 'SELF' },
      fullName: 'Someone Else',
      notes: 'first visit',
    });

    expect(out).toBe(BOOKING);
    expect(flow.confirmForSubject).toHaveBeenCalledWith(
      'guest-tenant',
      'conv-1',
      SESSION.principal,
      {
        // The account name wins over a body name; the phone is never taken from the request.
        fullName: 'Sara Ali',
        phone: '+966512345678',
        email: 'sara@example.com',
        hasInsurance: undefined,
        notes: 'first visit',
      },
    );
    expect(linking.linkSelfBooking).toHaveBeenCalledWith({
      patientId: 'pat-1',
      tenantId: 'clinic-a',
      customerId: 'cust-9',
    });
    expect(patients.update).not.toHaveBeenCalled();
  });

  it('an account without a name needs one in the body, and keeps it', async () => {
    const nameless = { ...ACTIVE, full_name: null };
    const a = build(nameless);
    await expect(
      a.service.confirm(ME, SESSION, { subject: { type: 'SELF' } }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason: 'PATIENT_NAME_REQUIRED' },
    });
    expect(a.flow.confirmForSubject).not.toHaveBeenCalled();

    const b = build(nameless);
    await b.service.confirm(ME, SESSION, {
      subject: { type: 'SELF' },
      fullName: '  Omar Saleh ',
    });
    expect(b.flow.confirmForSubject).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fullName: 'Omar Saleh' }),
    );
    // Fills only an empty name.
    expect(b.patients.update).toHaveBeenCalledWith(
      { id: 'pat-1', full_name: IsNull() },
      { full_name: 'Omar Saleh' },
    );
  });

  it('a missing, deactivated or phoneless account cannot book', async () => {
    for (const p of [
      null,
      { ...ACTIVE, status: 'DEACTIVATED' },
      { ...ACTIVE, phone_e164: null },
    ]) {
      const { service, flow } = build(p);
      await expect(
        service.confirm(ME, SESSION, { subject: { type: 'SELF' } }),
      ).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
      expect(flow.confirmForSubject).not.toHaveBeenCalled();
    }
  });

  it('a booking that failed links nothing', async () => {
    const { service, flow, linking } = build(ACTIVE);
    flow.confirmForSubject.mockRejectedValue(
      Object.assign(new Error('taken'), { code: 'SLOT_ALREADY_BOOKED' }),
    );
    await expect(
      service.confirm(ME, SESSION, { subject: { type: 'SELF' } }),
    ).rejects.toMatchObject({ code: 'SLOT_ALREADY_BOOKED' });
    expect(linking.linkSelfBooking).not.toHaveBeenCalled();
  });

  it('a link failure never fails a booking that already exists', async () => {
    const { service, linking } = build(ACTIVE);
    linking.linkSelfBooking.mockRejectedValue(new Error('db down'));
    await expect(
      service.confirm(ME, SESSION, { subject: { type: 'SELF' } }),
    ).resolves.toBe(BOOKING);
  });
  describe('for a family member (T052)', () => {
    const FOR_CHILD = {
      subject: { type: 'DEPENDENT' as const, dependentId: 'dep-1' },
      notes: 'fever',
      email: 'ignored@example.com',
    };

    it("opens the dependant's clinic record on the guardian's phone and links it before the appointment", async () => {
      const { service, flow, customers, linking, dependents, patients } = build(
        { ...ACTIVE, full_name: null },
      );

      await expect(service.confirm(ME, SESSION, FOR_CHILD)).resolves.toBe(
        BOOKING,
      );
      expect(dependents.bookable).toHaveBeenCalledWith('pat-1', 'dep-1');
      const [, , , input, resolve] = flow.confirmForSubject.mock.calls[0];
      // The dependant's name; the guardian's verified phone; no account email on a child's record.
      expect(input).toEqual({
        fullName: 'Lina Ali',
        phone: '+966512345678',
        hasInsurance: undefined,
        notes: 'fever',
      });

      // The flow calls the resolver inside the booking, with the clinic it is booking.
      await expect(resolve('clinic-a')).resolves.toEqual({ id: 'cust-child' });
      expect(customers.findOrCreateDependentCustomer).toHaveBeenCalledWith(
        'clinic-a',
        CHILD,
        '+966512345678',
      );
      expect(linking.linkDependentBooking).toHaveBeenCalledWith({
        patientId: 'pat-1',
        tenantId: 'clinic-a',
        customerId: 'cust-child',
        dependentId: 'dep-1',
      });
      // No SELF link, and the account name is not required nor written.
      expect(linking.linkSelfBooking).not.toHaveBeenCalled();
      expect(patients.update).not.toHaveBeenCalled();
    });

    it("another patient's (or a removed) dependant is a 404 and books nothing", async () => {
      const { service, flow, dependents } = build(ACTIVE);
      dependents.bookable.mockRejectedValue(
        Object.assign(new Error('nf'), { code: 'NOT_FOUND' }),
      );
      await expect(
        service.confirm(ME, SESSION, FOR_CHILD),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(flow.confirmForSubject).not.toHaveBeenCalled();
    });

    it('a clinic record that is already someone else on the account stops the booking', async () => {
      const { service, flow, linking } = build(ACTIVE);
      linking.linkDependentBooking.mockRejectedValue(
        Object.assign(new Error('c'), { code: 'CONFLICT' }),
      );
      flow.confirmForSubject.mockImplementation(
        async (
          _t: string,
          _c: string,
          _p: unknown,
          _i: unknown,
          resolve: (tenantId: string) => Promise<unknown>,
        ) => {
          await resolve('clinic-a');
          return { booking: BOOKING, tenantId: 'clinic-a', customerId: 'x' };
        },
      );
      await expect(
        service.confirm(ME, SESSION, FOR_CHILD),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });
  });
});
