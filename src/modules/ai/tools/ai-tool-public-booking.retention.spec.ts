import { sealPatientIdentity } from '../../public-booking/booking-patient-identity';
import { AiToolDispatchService } from './ai-tool-dispatch.service';

/**
 * The website assistant asks again only for what a change really invalidated (the same rule the
 * WhatsApp assistant applies, `keepValidChoices`), and books with an ID number instead of a phone.
 * Driven through `execute()`, with the patch rules of the real session service.
 */
describe('website assistant — nothing is asked twice, and an ID number books', () => {
  const CLINIC = '00000000-0000-4000-8000-000000000001';
  const B1 = '10000000-0000-4000-8000-000000000001';
  const B2 = '10000000-0000-4000-8000-000000000002';
  const SVC = '50000000-0000-4000-8000-000000000001';
  const LONG = '50000000-0000-4000-8000-000000000002';
  const DOC = 'd0000000-0000-4000-8000-000000000001';
  const DOC2 = 'd0000000-0000-4000-8000-000000000002';
  const AT = new Date(Date.now() + 86_400_000).toISOString();

  function build(opts: { paymentRequired?: boolean; session?: Record<string, unknown> } = {}) {
    let session: Record<string, any> = {
      selectedClinicId: CLINIC,
      selectedBranchId: B1,
      selectedServiceIds: [SVC],
      selectedDoctorId: DOC,
      selectedStartAt: AT,
      ...opts.session,
    };
    const offered: Record<string, string[]> = { [B1]: [SVC, LONG], [B2]: [SVC] };
    const discovery = {
      isClinicBookingOpen: jest.fn(async () => true),
      clinicDetail: jest.fn(async () => ({
        clinic: { id: CLINIC, name: 'Noor' },
        branches: [{ id: B1, name: 'One' }, { id: B2, name: 'Two' }],
      })),
      listBranchServices: jest.fn(async (_t: string, b: string, f: { serviceIds?: string[] } = {}) =>
        offered[b]
          .filter((id) => !f.serviceIds || f.serviceIds.includes(id))
          .map((id) => ({ id, name: id, bookable: true, durationMinutes: 30 })),
      ),
      listBranchDoctors: jest.fn(async () => [{ id: DOC }, { id: DOC2 }]),
      serviceSelection: jest.fn(async () => ({
        minutes: 30,
        notOfferedAtBranch: [],
        notOfferedByDoctor: [],
      })),
    };
    const availability = { verifySlot: jest.fn(async () => ({ bookable: true, reasons: [] as string[] })) };
    const customers = {
      findOrCreateForBookingByIdentity: jest.fn(async () => ({
        customer: { id: 'cust-1' },
        identityOnRecord: true,
      })),
      findOneOrThrow: jest.fn(async () => ({ id: 'cust-1' })),
    };
    const appointments = {
      create: jest.fn(async (..._args: any[]) => ({ id: 'appt-1', status: 'CONFIRMED', start_at: new Date(AT) })),
    };
    const bookingContext = {
      getSelection: jest.fn(async () => ({ ...session })),
      signedInPatient: jest.fn(async (): Promise<unknown> => undefined),
      linkSignedInBooking: jest.fn(),
      patchSelection: jest.fn(async (_t: string, _c: string, p: Record<string, unknown>) => {
        session = { ...session, ...p };
        return session;
      }),
      resolveTenantFromBranch: jest.fn(async () => CLINIC),
      requireContext: jest.fn(async () => ({
        tenantId: CLINIC,
        branchId: session.selectedBranchId,
        serviceIds: session.selectedServiceIds ?? [],
        staffId: session.selectedDoctorId ?? undefined,
        startAt: session.selectedStartAt ?? undefined,
      })),
    };
    const deps: any[] = new Array(18).fill({});
    deps[0] = appointments;
    deps[1] = availability;
    deps[2] = discovery;
    deps[6] = customers;
    deps[9] = {
      query: jest.fn(async (sql: string) =>
        /INSERT INTO ai_tool_calls[\s\S]*RETURNING id/.test(sql) ? [{ id: 'row-1' }] : [],
      ),
    };
    deps[11] = { getSettings: jest.fn(async () => ({ payment_required: !!opts.paymentRequired })) };
    deps[13] = bookingContext;
    deps[14] = { ensureBotActor: jest.fn(async () => ({ id: 'bot' })) };
    deps[15] = { getCorrelationId: () => 'corr', run: (fn: () => unknown) => fn(), setPrincipal: jest.fn() };
    deps[16] = { get: jest.fn(async () => session), patch: jest.fn() };
    const service: any = new (AiToolDispatchService as any)(...deps);
    const call = (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> =>
      service.execute(
        { tenantId: 't1', aiConversationId: 'c1', turnId: 'turn-1', actorUserId: 'g', principal: { guest: true } },
        { id: 'x', name, arguments: JSON.stringify(args) },
      );
    return { call, session: () => session, availability, discovery, customers, appointments, bookingContext };
  }

  it.each([
    ['select_clinic', { clinicId: CLINIC }],
    ['select_branch', { branchId: B1 }],
    ['select_doctor', { staffId: DOC }],
  ])('%s with the current choice changes nothing', async (tool, args) => {
    const h = build();
    const res = await h.call(tool, args);
    expect(res.error).toBeUndefined();
    expect(res).toMatchObject({ success: true, unchanged: true });
    expect(h.bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('a new branch keeps the service, doctor and time that are valid there', async () => {
    const h = build();
    const res = await h.call('select_branch', { branchId: B2 });
    expect(res.cleared).toBeUndefined();
    expect(h.session()).toMatchObject({
      selectedBranchId: B2,
      selectedServiceIds: [SVC],
      selectedDoctorId: DOC,
      selectedStartAt: AT,
    });
  });

  it('a new branch that does not offer the service clears it and what depended on it, and says so', async () => {
    const h = build({ session: { selectedServiceIds: [LONG] } });
    const res = await h.call('select_branch', { branchId: B2 });
    expect(res.cleared).toEqual(['service', 'doctor', 'time']);
    expect(h.session()).toMatchObject({
      selectedServiceIds: null,
      selectedDoctorId: null,
      selectedStartAt: null,
    });
  });

  it('a new doctor keeps the time only when free then', async () => {
    const free = build();
    expect((await free.call('select_doctor', { staffId: DOC2 })).timeCleared).toBeUndefined();
    expect(free.session()).toMatchObject({ selectedDoctorId: DOC2, selectedStartAt: AT });

    const busy = build();
    busy.availability.verifySlot.mockResolvedValue({ bookable: false, reasons: ['taken'] });
    expect((await busy.call('select_doctor', { staffId: DOC2 })).timeCleared).toBe(true);
    expect(busy.session().selectedStartAt).toBeNull();
  });

  it('a time that no longer fits the new service is cleared, not kept for the booking to refuse', async () => {
    const h = build();
    h.availability.verifySlot.mockResolvedValue({ bookable: false, reasons: ['too short'] });
    expect((await h.call('select_service', { serviceIds: [LONG] })).timeCleared).toBe(true);
    expect(h.session()).toMatchObject({ selectedServiceIds: [LONG], selectedDoctorId: DOC, selectedStartAt: null });
  });

  describe('booking', () => {
    const identity = { type: 'NATIONAL_ID' as const, number: '1098765432' };
    const given = () => ({ patientIdentity: sealPatientIdentity(identity) });

    it('needs an ID number, never a phone', async () => {
      const h = build();
      const res = await h.call('book_public_appointment', { fullName: 'Sara Ali' });
      expect(res).toMatchObject({ success: false, errorCode: 'IDENTITY_REQUIRED' });
      expect(h.appointments.create).not.toHaveBeenCalled();
    });

    it('books with it, then keeps no number in the session; the same person is not asked again', async () => {
      const h = build({ session: given() });
      expect((await h.call('book_public_appointment', { fullName: 'Sara Ali' })).success).toBe(true);
      expect(h.customers.findOrCreateForBookingByIdentity).toHaveBeenCalledWith(CLINIC, {
        fullName: 'Sara Ali',
        identity,
        phone: undefined,
        phoneVerified: false,
        email: undefined,
      });
      expect(JSON.stringify(h.session())).not.toContain(identity.number);
      expect((await h.call('book_public_appointment', { fullName: 'Sara Ali' })).success).toBe(true);
      expect(await h.call('book_public_appointment', { fullName: 'Omar Ali' })).toMatchObject({
        errorCode: 'IDENTITY_REQUIRED',
      });
    });

    it('signed in: the account’s number is used whatever was typed, and the booking is shown in the account', async () => {
      const account = { id: 'pat-1', phone: '+966501234567', fullName: 'Sara Ali', email: null };
      const h = build({ session: given() });
      h.bookingContext.signedInPatient.mockResolvedValue(account);
      h.customers.findOrCreateForBookingByIdentity.mockResolvedValue({
        customer: { id: 'cust-2' },
        identityOnRecord: true,
        phoneOnRecord: true,
      } as never);
      const res = await h.call('book_public_appointment', { phone: '0509999999' });
      expect(res.success).toBe(true);
      expect(h.customers.findOrCreateForBookingByIdentity).toHaveBeenCalledWith(
        CLINIC,
        expect.objectContaining({ fullName: 'Sara Ali', phone: account.phone, phoneVerified: true }),
      );
      expect(h.bookingContext.linkSignedInBooking).toHaveBeenCalledWith(account, {
        tenantId: CLINIC,
        customerId: 'cust-2',
        fullName: 'Sara Ali',
      });
    });

    it('signed in, but the record carries another number: staff get a note and the account is not linked', async () => {
      const h = build({ session: given() });
      h.bookingContext.signedInPatient.mockResolvedValue({ id: 'pat-1', phone: '+966501234567', fullName: null, email: null });
      h.customers.findOrCreateForBookingByIdentity.mockResolvedValue({
        customer: { id: 'cust-2' },
        identityOnRecord: true,
        phoneOnRecord: false,
      } as never);
      expect((await h.call('book_public_appointment', { fullName: 'Sara Ali' })).success).toBe(true);
      expect(h.appointments.create.mock.calls[0][2].notes).toContain('+966501234567');
      expect(h.bookingContext.linkSignedInBooking).not.toHaveBeenCalled();
    });

    it('a number that could not be put on the file leaves staff a note, and tells the visitor nothing', async () => {
      const h = build({ session: given() });
      h.customers.findOrCreateForBookingByIdentity.mockResolvedValue({
        customer: { id: 'cust-2' },
        identityOnRecord: false,
      });
      const res = await h.call('book_public_appointment', { fullName: 'Sara Ali', notes: 'first visit' });
      expect(res.success).toBe(true);
      expect(JSON.stringify(res)).not.toContain('not saved');
      expect(h.appointments.create.mock.calls[0][2].notes).toMatch(/^first visit\n.*not saved/);
    });

    it('an unusable phone is ignored; a clinic with online payment needs an email instead', async () => {
      const h = build({ session: given(), paymentRequired: true });
      const res = await h.call('book_public_appointment', { fullName: 'Sara Ali', phone: '12' });
      expect(res).toMatchObject({ success: false, errorCode: 'EMAIL_REQUIRED_FOR_PAYMENT' });
      expect(h.appointments.create).not.toHaveBeenCalled();
      // Insured: nothing to pay online, so nothing more is asked.
      const insured = await h.call('book_public_appointment', { fullName: 'Sara Ali', hasInsurance: true });
      expect(insured.success).toBe(true);
    });
  });
});
