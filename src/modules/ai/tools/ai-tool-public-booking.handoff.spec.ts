import { AiToolDispatchService } from './ai-tool-dispatch.service';

/**
 * Spec 022 (T042, contract public-booking-v2.md §3) — with
 * PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT on, the marketplace assistant hands a complete
 * selection to the verified booking sheet instead of booking for a guest. Off, nothing changes.
 * Only the anonymous marketplace widget (a guest principal) is affected.
 */
describe('book_public_appointment — verified-patient handoff (spec 022, T042)', () => {
  function build() {
    const attempts: any[][] = [];
    const query = jest.fn(async (sql: string, params: any[]) => {
      if (
        String(sql).includes('INSERT INTO ai_tool_calls') &&
        params?.[7]?.startsWith?.('attempt:')
      ) {
        attempts.push(params);
      }
      if (
        String(sql).includes('INSERT INTO ai_tool_calls') &&
        !params?.[7]?.startsWith?.('attempt:')
      ) {
        return [{ id: 'row-1' }];
      }
      return [];
    });
    const session: Record<string, any> = { pendingConfirmations: {} };
    const sessions = {
      get: jest.fn(async () => session),
      patch: jest.fn(async (_t: string, _c: string, p: any) =>
        Object.assign(session, p),
      ),
    };
    const appointments = {
      findOne: jest.fn(),
      findAll: jest.fn(),
      cancel: jest.fn(async (_t: string, _a: string, id: string) => ({
        id,
        status: 'CANCELLED',
      })),
      reschedule: jest.fn(async (_t: string, _a: string, id: string) => ({
        id,
        start_at: 'S',
        end_at: 'E',
      })),
    };
    // GAP-18: the clinic's self-service switches gate the assistant too; these tests run a clinic that enabled both.
    const tenants = {
      getSettings: jest.fn(async () => ({
        cancellation_hours: 24,
        self_cancellation_enabled: true,
        self_reschedule_enabled: true,
      })),
    };
    const discovery = {
      cityCoverage: jest.fn(),
      clinicDetail: jest.fn(),
      listBranchServices: jest.fn(),
      listBranchDoctors: jest.fn(),
    };
    const bookingContext = {
      getSelection: jest.fn(async () => ({})),
      signedInPatient: jest.fn(async (): Promise<unknown> => undefined),
      linkSignedInBooking: jest.fn(),
      patchSelection: jest.fn(async () => ({ language: 'en' })),
      resolveTenantFromBranch: jest.fn(),
      requireContext: jest.fn(),
      selectionSummary: jest.fn(),
    };
    const deps: any[] = new Array(18).fill({});
    deps[0] = appointments;
    deps[2] = discovery;
    deps[9] = { query };
    deps[11] = tenants;
    deps[13] = bookingContext;
    deps[15] = { getCorrelationId: () => 'corr' };
    deps[16] = sessions;
    const service: any = new (AiToolDispatchService as any)(...deps);
    const call = (name: string, args: any, ctx: any) =>
      service.execute(
        { tenantId: 't1', aiConversationId: 'c1', turnId: 'turn-1', ...ctx },
        { id: 'x', name, arguments: JSON.stringify(args) },
      );
    return {
      service,
      call,
      attempts,
      appointments,
      tenants,
      discovery,
      bookingContext,
      session,
      query,
    };
  }

  const GUEST = { actorUserId: 'g1', principal: { guest: true } };
  const BOOKING = {
    tenantId: 'clinic-a',
    branchId: 'b1',
    serviceIds: ['s1'],
    staffId: 'd1',
    startAt: '2026-09-01T07:00:00.000Z',
  };
  const SUMMARY = {
    clinicName: 'Noor Clinic',
    serviceNames: ['Cleaning'],
    doctorName: 'Dr. Sara',
    startAt: '2026-09-01T07:00:00.000Z',
  };
  const FLAG = 'PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT';
  const saved = process.env[FLAG];
  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  it('flag on, guest: returns VERIFY_TO_CONFIRM with names only and books nothing', async () => {
    process.env[FLAG] = 'true';
    const { call, bookingContext, appointments } = build();
    bookingContext.requireContext.mockResolvedValue(BOOKING);
    bookingContext.selectionSummary.mockResolvedValue(SUMMARY);

    const result = await call('book_public_appointment', {}, GUEST);

    expect(result).toMatchObject({
      success: false,
      outcome: 'VERIFY_TO_CONFIRM',
      selection: SUMMARY,
    });
    expect(result.guidance).toMatch(/do not ask for their name or phone/);
    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      't1',
      'c1',
      GUEST.principal,
      'book',
    );
    expect(bookingContext.selectionSummary).toHaveBeenCalledWith(BOOKING);
    expect(Object.keys(appointments)).not.toContain('create');
  });

  it('flag on, guest, incomplete selection: the usual missing-step refusal, no handoff', async () => {
    process.env[FLAG] = 'true';
    const { call, bookingContext } = build();
    bookingContext.requireContext.mockRejectedValue(
      Object.assign(
        new Error('No slot has been selected for this booking yet.'),
        {
          code: 'UNPROCESSABLE_ENTITY',
        },
      ),
    );
    const result = await call('book_public_appointment', {}, GUEST);
    expect(result.outcome).toBeUndefined();
    expect(result.success).toBe(false);
    expect(bookingContext.selectionSummary).not.toHaveBeenCalled();
  });

  it('flag off: no handoff — a guest needs a name, then an ID number', async () => {
    delete process.env[FLAG];
    const { call, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(BOOKING);
    expect(await call('book_public_appointment', {}, GUEST)).toEqual({
      success: false,
      error: 'fullName is required to book.',
    });
    expect(
      await call('book_public_appointment', { fullName: 'A' }, GUEST),
    ).toMatchObject({ success: false, errorCode: 'IDENTITY_REQUIRED' });
    expect(bookingContext.selectionSummary).not.toHaveBeenCalled();
  });

  it('flag on: a non-guest caller is not handed off', async () => {
    process.env[FLAG] = 'true';
    const { call, bookingContext } = build();
    const result = await call(
      'book_public_appointment',
      { fullName: 'A' },
      { actorUserId: 'u1' },
    );
    expect(result.outcome).toBeUndefined();
    expect(bookingContext.selectionSummary).not.toHaveBeenCalled();
  });
});
