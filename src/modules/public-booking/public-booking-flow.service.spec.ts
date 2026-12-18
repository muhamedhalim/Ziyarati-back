import { PublicBookingFlowService } from './public-booking-flow.service';
import { SESSION_UNSET } from '../ai-orchestrator/conversation-session.service';

/**
 * Spec 014 (Clinic Platform Completion) — T066/T067 unit coverage for the
 * deterministic (non-AI) booking flow orchestrator. Every collaborator is
 * faked at the seam `PublicBookingFlowService` actually calls — this proves
 * ITS OWN validation/wiring, not the collaborators' behaviour (those are
 * covered by their own specs: `payment-link.service.createIfDue.spec.ts`,
 * `public-booking-context.ensure-conversation.spec.ts`).
 */

const TENANT = 'clinic-a';
const CONV = 'conv-1';
const PRINCIPAL = {
  id: 'guest-1',
  tenantId: '__guest__',
  roles: [],
  permissions: [],
  guest: true as const,
};

function build(overrides: Partial<Record<string, unknown>> = {}) {
  const bookingContext = {
    getSelection: jest.fn(),
    patchSelection: jest.fn().mockResolvedValue(undefined),
    resolveTenantFromBranch: jest.fn().mockResolvedValue(TENANT),
    requireContext: jest.fn(),
  };
  const discovery = {
    clinicDetail: jest.fn(),
    listBranchServices: jest.fn(),
    listBranchDoctors: jest.fn(),
    // The shared duration resolver, fed from the same fixture the tests give
    // `listBranchServices` (id + durationMinutes), so each test states its
    // service durations once.
    serviceSelection: jest.fn(),
  };
  discovery.serviceSelection.mockImplementation(
    async (_t: string, _b: string, ids: string[] = []) => {
      const offered = ((await discovery.listBranchServices()) ?? []) as {
        id: string;
        durationMinutes?: number;
      }[];
      const byId = new Map(offered.map((o) => [o.id, o.durationMinutes ?? 0]));
      return {
        minutes: ids.reduce((sum, id) => sum + (byId.get(id) ?? 0), 0),
        notOfferedAtBranch: [],
        notOfferedByDoctor: [],
      };
    },
  );
  const availabilityService = {
    publicWindows: jest.fn(),
    verifySlot: jest
      .fn()
      .mockResolvedValue({ bookable: true, reasonCodes: [], reasons: [] }),
  };
  const customers = { findOrCreateForBooking: jest.fn() };
  const appointments = { create: jest.fn() };
  const paymentLinks = { createIfDue: jest.fn() };
  const botActor = {
    ensureBotActor: jest.fn().mockResolvedValue({ id: 'bot-1' }),
  };
  const tenantContext = {
    run: jest.fn((fn: () => unknown) => fn()),
    setPrincipal: jest.fn(),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };

  const deps = {
    bookingContext,
    discovery,
    availabilityService,
    customers,
    appointments,
    paymentLinks,
    botActor,
    tenantContext,
    audit,
    ...overrides,
  };

  const service = new PublicBookingFlowService(
    deps.bookingContext as never,
    deps.discovery as never,
    deps.availabilityService as never,
    deps.customers as never,
    deps.appointments as never,
    deps.paymentLinks as never,
    deps.botActor as never,
    deps.tenantContext as never,
    deps.audit as never,
  );

  return { service, ...deps };
}

describe('PublicBookingFlowService.selectClinic', () => {
  it('auto-selects the branch when the clinic has exactly one', async () => {
    const { service, discovery, bookingContext } = build();
    discovery.clinicDetail.mockResolvedValue({
      branches: [{ id: 'branch-1' }],
    });

    await service.selectClinic(TENANT, CONV, PRINCIPAL, 'clinic-a');

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedClinicId: 'clinic-a',
      selectedBranchId: 'branch-1',
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('leaves the branch unset when the clinic has more than one', async () => {
    const { service, discovery, bookingContext } = build();
    discovery.clinicDetail.mockResolvedValue({
      branches: [{ id: 'branch-1' }, { id: 'branch-2' }],
    });

    await service.selectClinic(TENANT, CONV, PRINCIPAL, 'clinic-a');

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(
      TENANT,
      CONV,
      expect.objectContaining({ selectedBranchId: undefined }),
    );
  });

  it('rejects an unknown or ineligible clinic id as NOT_FOUND, uniformly', async () => {
    const { service, discovery } = build();
    discovery.clinicDetail.mockRejectedValue(new Error('does not exist'));

    await expect(
      service.selectClinic(TENANT, CONV, PRINCIPAL, 'nope'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('PublicBookingFlowService.selectBranch', () => {
  it('rejects a branch whose real owner disagrees with an already-selected clinic', async () => {
    const { service, bookingContext } = build();
    bookingContext.resolveTenantFromBranch.mockResolvedValue('clinic-b');
    bookingContext.getSelection.mockResolvedValue({
      selectedClinicId: 'clinic-a',
    });

    await expect(
      service.selectBranch(TENANT, CONV, PRINCIPAL, 'branch-1'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('records the resolved owner and resets downstream selections', async () => {
    const { service, bookingContext } = build();
    bookingContext.resolveTenantFromBranch.mockResolvedValue('clinic-a');
    bookingContext.getSelection.mockResolvedValue({
      selectedClinicId: undefined,
    });

    await service.selectBranch(TENANT, CONV, PRINCIPAL, 'branch-1');

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedClinicId: 'clinic-a',
      selectedBranchId: 'branch-1',
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });
});

describe('PublicBookingFlowService.selectService', () => {
  it('rejects an empty selection', async () => {
    const { service } = build();
    await expect(
      service.selectService(TENANT, CONV, PRINCIPAL, []),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
  });

  it('rejects a service not offered at the selected branch', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
    });
    discovery.listBranchServices.mockResolvedValue([{ id: 'svc-1' }]);

    await expect(
      service.selectService(TENANT, CONV, PRINCIPAL, ['svc-not-offered']),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
  });

  // D8: the website refuses what WhatsApp's catalogue would never offer, with
  // the D4 reason, instead of failing later at the doctor or booking step.
  it('refuses an offered service that cannot be booked, naming the reason', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
    });
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', bookable: true, unbookableReason: null },
      { id: 'svc-2', bookable: false, unbookableReason: 'VARIABLE_PRICE' },
    ]);

    await expect(
      service.selectService(TENANT, CONV, PRINCIPAL, ['svc-1', 'svc-2']),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: {
        unbookable: [{ serviceId: 'svc-2', reason: 'VARIABLE_PRICE' }],
      },
    });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
    // Looked up by exact id, so the list cap can never hide a valid choice.
    expect(discovery.listBranchServices).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { serviceIds: ['svc-1', 'svc-2'], byCategory: true },
    );
  });

  it('accepts every id that is offered and resets doctor/slot', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
    });
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1' },
      { id: 'svc-2' },
    ]);

    await service.selectService(TENANT, CONV, PRINCIPAL, ['svc-1', 'svc-2']);

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedServiceIds: ['svc-1', 'svc-2'],
      selectedCategoryId: SESSION_UNSET,
      selectedDoctorId: undefined,
      selectedStartAt: undefined,
    });
  });
});

describe('PublicBookingFlowService.selectDoctor', () => {
  it('rejects a doctor who does not work at the selected branch — the SAME predicate the AI flow uses', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      serviceIds: ['svc-1'],
    });
    discovery.listBranchDoctors.mockResolvedValue([{ id: 'doc-2' }]);

    await expect(
      service.selectDoctor(TENANT, CONV, PRINCIPAL, 'doc-1'),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
    );
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('accepts an eligible doctor and resets the slot', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      serviceIds: ['svc-1'],
    });
    discovery.listBranchDoctors.mockResolvedValue([{ id: 'doc-1' }]);

    await service.selectDoctor(TENANT, CONV, PRINCIPAL, 'doc-1');

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedDoctorId: 'doc-1',
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });
});

describe('PublicBookingFlowService.selectService', () => {
  const select = async (compatibleDoctors: string[]) => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      serviceIds: ['svc-1'],
    });
    discovery.listBranchServices.mockResolvedValue([{ id: 'svc-2' }]);
    discovery.listBranchDoctors.mockResolvedValue(
      compatibleDoctors.map((id) => ({ id })),
    );
    await service.selectService(TENANT, CONV, PRINCIPAL, ['svc-2']);
    return bookingContext.patchSelection.mock.calls[0][2];
  };

  it('keeps a doctor who can perform the new services', async () => {
    expect(await select(['doc-1'])).toEqual({
      selectedServiceIds: ['svc-2'],
      selectedCategoryId: SESSION_UNSET,
    });
  });

  it('clears a doctor, and their time, who cannot', async () => {
    expect(await select(['doc-2'])).toEqual({
      selectedServiceIds: ['svc-2'],
      selectedCategoryId: SESSION_UNSET,
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });
});

describe('PublicBookingFlowService.availability', () => {
  it('sums the selected services duration into the requested slot size', async () => {
    const { service, bookingContext, discovery, availabilityService } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      serviceIds: ['svc-1', 'svc-2'],
    });
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 15 },
      { id: 'svc-2', durationMinutes: 20 },
      { id: 'svc-3', durationMinutes: 99 },
    ]);
    availabilityService.publicWindows.mockResolvedValue({
      timezone: 'Asia/Riyadh',
      windows: [{ startAt: '2026-09-01T09:00:00Z' }],
      shifts: ['one shift'],
    });

    const result = await service.availability(
      TENANT,
      CONV,
      PRINCIPAL,
      '2026-09-01',
      '2026-09-02',
    );

    expect(availabilityService.publicWindows).toHaveBeenCalledWith(TENANT, {
      branchId: 'branch-1',
      staffId: 'doc-1',
      fromDate: '2026-09-01',
      toDate: '2026-09-02',
      slotMinutes: 35,
      // A slot that has already started is never offered (confirm would refuse it).
      notBefore: expect.any(Date),
    });
    expect(result).toEqual({
      timezone: 'Asia/Riyadh',
      slots: [{ startAt: '2026-09-01T09:00:00Z' }],
      shifts: ['one shift'],
    });
  });
});

describe('PublicBookingFlowService.selectSlot', () => {
  it('rejects a non-ISO timestamp', async () => {
    const { service } = build();
    await expect(
      service.selectSlot(TENANT, CONV, PRINCIPAL, 'not-a-date'),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
  });

  it('records a valid future timestamp', async () => {
    const { service, bookingContext, discovery } = build();
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 30 },
    ]);
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      serviceIds: ['svc-1'],
    });
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

    await service.selectSlot(TENANT, CONV, PRINCIPAL, future);

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedStartAt: future,
    });
  });

  it('refuses a time the shared engine would not offer, and records nothing', async () => {
    const { service, bookingContext, availabilityService, discovery } = build();
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 30 },
    ]);
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      serviceIds: ['svc-1'],
    });
    availabilityService.verifySlot.mockResolvedValue({
      bookable: false,
      reasonCodes: ['OCCUPIED'],
      reasons: ['the staff member already has an appointment in this window'],
    });
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

    await expect(
      service.selectSlot(TENANT, CONV, PRINCIPAL, future),
    ).rejects.toMatchObject({ code: 'SLOT_ALREADY_BOOKED' });
    expect(availabilityService.verifySlot).toHaveBeenCalledWith(TENANT, {
      branchId: 'branch-1',
      staffId: 'doc-1',
      start: new Date(future),
      minutes: 30,
    });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('D8: refuses a time when the doctor no longer performs the chosen service, as WhatsApp does', async () => {
    const { service, bookingContext, availabilityService, discovery } = build();
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 30 },
    ]);
    discovery.serviceSelection.mockResolvedValueOnce({
      minutes: 30,
      notOfferedAtBranch: [],
      notOfferedByDoctor: ['svc-1'],
    });
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      serviceIds: ['svc-1'],
    });
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

    await expect(
      service.selectSlot(TENANT, CONV, PRINCIPAL, future),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    expect(availabilityService.verifySlot).not.toHaveBeenCalled();
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('rejects a time that has already passed, before touching the session', async () => {
    const { service, bookingContext } = build();
    const past = new Date(Date.now() - 60_000).toISOString();

    await expect(
      service.selectSlot(TENANT, CONV, PRINCIPAL, past),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });
});

describe('PublicBookingFlowService.confirm', () => {
  const CTX = {
    tenantId: TENANT,
    branchId: 'branch-1',
    staffId: 'doc-1',
    startAt: '2026-09-01T09:00:00.000Z',
    serviceIds: ['svc-1'],
  };
  const APPT = {
    id: 'appt-1',
    status: 'CONFIRMED',
    payment_status: 'PENDING',
    start_at: new Date('2026-09-01T09:00:00.000Z'),
    end_at: new Date('2026-09-01T09:20:00.000Z'),
    total_amount: 100,
    currency: 'SAR',
  };

  it('runs the write under the clinic bot actor, inside that tenant context', async () => {
    const {
      service,
      bookingContext,
      customers,
      appointments,
      botActor,
      tenantContext,
      paymentLinks,
      audit,
    } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    customers.findOrCreateForBooking.mockResolvedValue({ id: 'cust-1' });
    appointments.create.mockResolvedValue(APPT);
    paymentLinks.createIfDue.mockResolvedValue({
      token: 'pl-token',
      amount: 100,
      currency: 'SAR',
      payUrl: 'https://app.test/pay/pl-token',
    });

    const result = await service.confirm(TENANT, CONV, PRINCIPAL, {
      fullName: 'Visitor',
      phone: '+966500000000',
    });

    expect(botActor.ensureBotActor).toHaveBeenCalledWith(TENANT);
    expect(tenantContext.run).toHaveBeenCalled();
    expect(tenantContext.setPrincipal).toHaveBeenCalledWith({ id: 'bot-1' });
    expect(appointments.create).toHaveBeenCalledWith(
      TENANT,
      'bot-1',
      expect.objectContaining({
        branchId: 'branch-1',
        customerId: 'cust-1',
        staffId: 'doc-1',
        startAt: CTX.startAt,
        serviceIds: ['svc-1'],
        hasInsurance: false,
      }),
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      bookingCustomerId: 'cust-1',
    });
    expect(audit.record).toHaveBeenCalledWith(
      'appointment.booked_publicly',
      TENANT,
      'appt-1',
      expect.objectContaining({ hasInsurance: false }),
      // Context arg: branch. The visitor is anonymous, so still no actor.
      expect.objectContaining({ branchId: null }),
    );
    expect(result).toMatchObject({
      appointmentId: 'appt-1',
      hasInsurance: false,
      // the server-built pay page URL reaches the visitor untouched
      paymentLink: {
        token: 'pl-token',
        amount: 100,
        currency: 'SAR',
        payUrl: 'https://app.test/pay/pl-token',
      },
    });
  });

  it('skips the payment link entirely when the visitor declared insurance', async () => {
    const { service, bookingContext, customers, appointments, paymentLinks } =
      build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    customers.findOrCreateForBooking.mockResolvedValue({ id: 'cust-1' });
    appointments.create.mockResolvedValue({
      ...APPT,
      payment_status: 'INSURANCE',
    });

    const result = await service.confirm(TENANT, CONV, PRINCIPAL, {
      fullName: 'Visitor',
      phone: '+966500000000',
      hasInsurance: true,
    });

    expect(paymentLinks.createIfDue).not.toHaveBeenCalled();
    expect(appointments.create).toHaveBeenCalledWith(
      TENANT,
      'bot-1',
      expect.objectContaining({ hasInsurance: true }),
    );
    expect(result.paymentLink).toBeUndefined();
    expect(result.hasInsurance).toBe(true);
  });
});

describe('spec 022 (T040) — any available doctor', () => {
  const CTX_ANY = {
    tenantId: TENANT,
    branchId: 'branch-1',
    serviceIds: ['svc-1', 'svc-2'],
    doctorMode: 'ANY' as const,
  };
  const withAny = () =>
    build({
      availabilityService: {
        publicWindows: jest.fn(),
        publicWindowsAnyStaff: jest.fn(),
        pickStaffForWindow: jest.fn(),
        verifySlot: jest.fn(),
      },
    });

  it('is recorded only when some doctor at the branch performs the selected services', async () => {
    const { service, bookingContext, discovery } = withAny();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      serviceIds: ['svc-1'],
    });
    discovery.listBranchDoctors.mockResolvedValue([]);
    await expect(
      service.selectAnyDoctor(TENANT, CONV, PRINCIPAL),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();

    discovery.listBranchDoctors.mockResolvedValue([{ id: 'doc-1' }]);
    await service.selectAnyDoctor(TENANT, CONV, PRINCIPAL);
    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      {
        serviceIds: ['svc-1'],
        configuredOnly: true,
      },
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: 'ANY',
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('availability is the union over exactly the eligible doctors, with the selection duration', async () => {
    const { service, bookingContext, discovery, availabilityService } =
      withAny();
    bookingContext.requireContext.mockResolvedValue(CTX_ANY);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 15 },
      { id: 'svc-2', durationMinutes: 20 },
    ]);
    discovery.listBranchDoctors.mockResolvedValue([
      { id: 'doc-1' },
      { id: 'doc-2' },
    ]);
    (
      availabilityService as unknown as { publicWindowsAnyStaff: jest.Mock }
    ).publicWindowsAnyStaff.mockResolvedValue({
      timezone: 'Asia/Riyadh',
      windows: [{ startAt: 'a', endAt: 'b' }],
      shifts: ['one shift'],
    });

    const result = await service.availability(
      TENANT,
      CONV,
      PRINCIPAL,
      '2026-09-01',
      '2026-09-02',
    );

    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      TENANT,
      CONV,
      PRINCIPAL,
      'doctor',
      { allowAnyDoctor: true },
    );
    expect(availabilityService.publicWindows).not.toHaveBeenCalled();
    expect(
      (availabilityService as unknown as { publicWindowsAnyStaff: jest.Mock })
        .publicWindowsAnyStaff,
    ).toHaveBeenCalledWith(TENANT, {
      branchId: 'branch-1',
      staffIds: ['doc-1', 'doc-2'],
      fromDate: '2026-09-01',
      toDate: '2026-09-02',
      slotMinutes: 35,
      notBefore: expect.any(Date),
    });
    // Same anonymous-safe shape — no doctor in it.
    expect(result).toEqual({
      timezone: 'Asia/Riyadh',
      slots: [{ startAt: 'a', endAt: 'b' }],
      shifts: ['one shift'],
    });
  });

  it('choosing a time assigns a doctor for the whole duration and records both', async () => {
    const { service, bookingContext, discovery, availabilityService } =
      withAny();
    const pick = (
      availabilityService as unknown as { pickStaffForWindow: jest.Mock }
    ).pickStaffForWindow;
    bookingContext.requireContext.mockResolvedValue(CTX_ANY);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 15 },
      { id: 'svc-2', durationMinutes: 20 },
    ]);
    discovery.listBranchDoctors.mockResolvedValue([
      { id: 'doc-1' },
      { id: 'doc-2' },
    ]);
    pick.mockResolvedValue('doc-2');
    const start = new Date(Date.now() + 24 * 60 * 60_000);

    await service.selectSlot(TENANT, CONV, PRINCIPAL, start.toISOString());

    expect(pick).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      ['doc-1', 'doc-2'],
      start,
      new Date(start.getTime() + 35 * 60_000),
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedStartAt: start.toISOString(),
      selectedDoctorId: 'doc-2',
    });
  });

  it('a time no eligible doctor can take is a 409 and records nothing', async () => {
    const { service, bookingContext, discovery, availabilityService } =
      withAny();
    bookingContext.requireContext.mockResolvedValue(CTX_ANY);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'svc-1', durationMinutes: 15 },
    ]);
    discovery.listBranchDoctors.mockResolvedValue([{ id: 'doc-1' }]);
    (
      availabilityService as unknown as { pickStaffForWindow: jest.Mock }
    ).pickStaffForWindow.mockResolvedValue(null);

    await expect(
      service.selectSlot(
        TENANT,
        CONV,
        PRINCIPAL,
        new Date(Date.now() + 3_600_000).toISOString(),
      ),
    ).rejects.toMatchObject({ code: 'SLOT_ALREADY_BOOKED' });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('new services keep "any doctor" but drop the doctor assigned to the old time', async () => {
    const { service, bookingContext, discovery } = withAny();
    bookingContext.requireContext.mockResolvedValue({
      ...CTX_ANY,
      staffId: 'doc-1',
    });
    discovery.listBranchServices.mockResolvedValue([{ id: 'svc-3' }]);

    await service.selectService(TENANT, CONV, PRINCIPAL, ['svc-3']);

    expect(discovery.listBranchDoctors).not.toHaveBeenCalled();
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedServiceIds: ['svc-3'],
      selectedCategoryId: SESSION_UNSET,
      selectedDoctorId: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });
});

describe('spec 022 (T041) — one confirm core, legacy contract unchanged', () => {
  const CTX = {
    tenantId: TENANT,
    branchId: 'branch-1',
    staffId: 'doc-1',
    startAt: '2026-09-01T09:00:00.000Z',
    serviceIds: ['svc-1'],
  };
  const APPT = {
    id: 'appt-1',
    status: 'CONFIRMED',
    payment_status: 'PENDING',
    start_at: new Date('2026-09-01T09:00:00.000Z'),
    end_at: new Date('2026-09-01T09:20:00.000Z'),
    total_amount: 100,
    currency: 'SAR',
    booked_timezone: 'Asia/Riyadh',
    branch: { id: 'branch-1', timezone: 'Asia/Riyadh' },
    customer: { id: 'cust-1' },
  };
  const setup = () => {
    const ctx = build();
    ctx.bookingContext.requireContext.mockResolvedValue(CTX);
    ctx.customers.findOrCreateForBooking.mockResolvedValue({ id: 'cust-1' });
    ctx.appointments.create.mockResolvedValue(APPT);
    ctx.paymentLinks.createIfDue.mockResolvedValue(undefined);
    return ctx;
  };

  it('the anonymous confirm returns exactly the pre-022 response object', async () => {
    const { service } = setup();
    const result = await service.confirm(TENANT, CONV, PRINCIPAL, {
      fullName: 'Visitor',
      phone: '+966500000000',
    });
    expect(result).toEqual({
      appointmentId: 'appt-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      startAt: APPT.start_at,
      endAt: APPT.end_at,
      timezone: 'Asia/Riyadh',
      totalAmount: 100,
      currency: 'SAR',
      hasInsurance: false,
    });
  });

  it('confirmForSubject returns the same booking plus the clinic and customer it booked for', async () => {
    const { service, customers } = setup();
    const out = await service.confirmForSubject(TENANT, CONV, PRINCIPAL, {
      fullName: 'Patient One',
      phone: '+966500000001',
      email: 'p@example.com',
    });
    expect(customers.findOrCreateForBooking).toHaveBeenCalledWith(TENANT, {
      fullName: 'Patient One',
      phone: '+966500000001',
      email: 'p@example.com',
    });
    expect(out).toMatchObject({
      tenantId: TENANT,
      customerId: 'cust-1',
      booking: { appointmentId: 'appt-1', hasInsurance: false },
    });
  });
});

/**
 * Step 2 of the booking sheet: main category first, then its services. The category is a backend
 * rule — the lists are filtered in SQL, the selection is checked and recorded, and the booking
 * write receives it — and no list offers a service the selection would refuse (NO_PROVIDER).
 */
describe('PublicBookingFlowService — main categories and bookability', () => {
  const CTX = { tenantId: TENANT, branchId: 'branch-1', serviceIds: [] };
  const DENTAL = { id: 'cat-dental', name: 'Dental' };
  const SKIN = { id: 'cat-skin', name: 'Skin' };

  it('lists only bookable services, narrowed to the asked category by the backend query', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    discovery.listBranchServices.mockResolvedValue([]);

    await service.listServices(TENANT, CONV, PRINCIPAL, 'branch', DENTAL.id);
    await service.listServices(TENANT, CONV, PRINCIPAL, 'branch');

    expect(discovery.listBranchServices.mock.calls).toEqual([
      [
        TENANT,
        'branch-1',
        { byCategory: true, bookableOnly: true, mainCategoryId: DENTAL.id },
      ],
      [TENANT, 'branch-1', { byCategory: true, bookableOnly: true }],
    ]);
  });

  it('lists the main categories of the bookable services, in the backend order, uncategorised last', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue({
      ...CTX,
      staffId: 'doc-1',
    });
    discovery.listBranchServices.mockResolvedValue([
      { id: 'clean', mainCategory: DENTAL },
      { id: 'white', mainCategory: DENTAL },
      { id: 'visit', mainCategory: null },
      { id: 'laser', mainCategory: SKIN },
    ]);

    expect(await service.listCategories(TENANT, CONV, PRINCIPAL)).toEqual([
      { id: DENTAL.id, name: 'Dental', serviceCount: 2 },
      { id: SKIN.id, name: 'Skin', serviceCount: 1 },
      { id: 'uncategorized', name: null, serviceCount: 1 },
    ]);
    // Same scope as the services: the selected doctor's, bookable only.
    expect(discovery.listBranchServices).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { byCategory: true, bookableOnly: true, staffId: 'doc-1' },
    );
  });

  it('no bookable service: no category at all', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    discovery.listBranchServices.mockResolvedValue([]);

    expect(await service.listCategories(TENANT, CONV, PRINCIPAL)).toEqual([]);
  });

  it('refuses a service outside the chosen category and records nothing', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'laser', mainCategory: SKIN, bookable: true },
    ]);

    await expect(
      service.selectService(TENANT, CONV, PRINCIPAL, ['laser'], DENTAL.id),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason: 'CATEGORY_MISMATCH' },
    });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('records the category with services that sit under it (uncategorised included)', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'clean', mainCategory: DENTAL, bookable: true },
    ]);
    await service.selectService(TENANT, CONV, PRINCIPAL, ['clean'], DENTAL.id);
    discovery.listBranchServices.mockResolvedValue([
      { id: 'visit', mainCategory: null, bookable: true },
    ]);
    await service.selectService(
      TENANT,
      CONV,
      PRINCIPAL,
      ['visit'],
      'uncategorized',
    );

    expect(bookingContext.patchSelection.mock.calls.map((c) => c[2])).toEqual([
      { selectedServiceIds: ['clean'], selectedCategoryId: DENTAL.id },
      { selectedServiceIds: ['visit'], selectedCategoryId: 'uncategorized' },
    ]);
  });

  it('NO_PROVIDER is still refused — the category never bypasses bookability', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(CTX);
    discovery.listBranchServices.mockResolvedValue([
      {
        id: 'implant',
        mainCategory: DENTAL,
        bookable: false,
        unbookableReason: 'NO_PROVIDER',
      },
    ]);

    await expect(
      service.selectService(TENANT, CONV, PRINCIPAL, ['implant'], DENTAL.id),
    ).rejects.toMatchObject({
      publicContext: {
        unbookable: [{ serviceId: 'implant', reason: 'NO_PROVIDER' }],
      },
    });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });

  it('passes the recorded category to the booking write, which enforces it', async () => {
    const { service, bookingContext, customers, appointments, paymentLinks } =
      build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: TENANT,
      branchId: 'branch-1',
      staffId: 'doc-1',
      startAt: '2026-09-01T09:00:00.000Z',
      serviceIds: ['clean'],
      mainCategoryId: DENTAL.id,
    });
    customers.findOrCreateForBooking.mockResolvedValue({ id: 'cust-1' });
    appointments.create.mockResolvedValue({
      id: 'appt-1',
      start_at: new Date(),
      end_at: new Date(),
    });
    paymentLinks.createIfDue.mockResolvedValue(undefined);

    await service.confirm(TENANT, CONV, PRINCIPAL, {
      fullName: 'Visitor',
      phone: '+966500000000',
    });

    expect(appointments.create).toHaveBeenCalledWith(
      TENANT,
      'bot-1',
      expect.objectContaining({ mainCategoryId: DENTAL.id }),
    );
  });
});
