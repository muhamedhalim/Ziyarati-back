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
    const linking = { linkSelfBooking: jest.fn().mockResolvedValue(undefined) };
    const service = new PatientBookingService(
      patients as never,
      flow as never,
      linking as never,
    );
    return { service, patients, flow, linking };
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
});
