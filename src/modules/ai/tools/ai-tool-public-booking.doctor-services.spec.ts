import { AppError, ErrorCode } from '../../../common/errors';
import { SESSION_UNSET } from '../../ai-orchestrator/conversation-session.service';
import { AiToolDispatchService } from './ai-tool-dispatch.service';

/**
 * The marketplace assistant applies the SAME doctor/service rules as the step-by-step sheet:
 *  - with a doctor selected, `list_branch_services` offers only that doctor's ASSIGNED services
 *    (no fallback to the whole branch);
 *  - a doctor can be chosen before a service, and choosing one clears only a service they were
 *    not assigned;
 *  - booking goes through `requireContext('book')`, which refuses an unassigned pair, so the
 *    model cannot book around the validation.
 * Driven through `execute()`, exactly as the model's calls reach the tools.
 */
describe('marketplace assistant — doctor-specific services', () => {
  const DOC_A = '123e4567-e89b-12d3-a456-426614174000';
  const DOC_B = '223e4567-e89b-12d3-a456-426614174000';
  const SVC_A = '323e4567-e89b-12d3-a456-426614174000';
  const GUEST = { actorUserId: 'g1', principal: { guest: true } };

  function build() {
    const query = jest.fn(async (sql: string, params: any[]) => {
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
    const appointments = { create: jest.fn() };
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
    deps[11] = { getSettings: jest.fn(async () => ({})) };
    deps[13] = bookingContext;
    deps[15] = { getCorrelationId: () => 'corr' };
    deps[16] = sessions;
    const service: any = new (AiToolDispatchService as any)(...deps);
    const call = (name: string, args: any) =>
      service.execute(
        { tenantId: 't1', aiConversationId: 'c1', turnId: 'turn-1', ...GUEST },
        { id: 'x', name, arguments: JSON.stringify(args) },
      );
    return { call, discovery, bookingContext, appointments };
  }

  it('list_branch_services is scoped to the selected doctor and says so', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [],
      staffId: DOC_A,
    });
    discovery.listBranchServices.mockResolvedValue([
      { id: SVC_A, name: 'Cleaning', durationMinutes: 30, price: 100 },
    ]);

    const res = await call('list_branch_services', {});

    expect(discovery.listBranchServices).toHaveBeenCalledWith('clinic', 'b1', {
      staffId: DOC_A,
    });
    expect(res).toMatchObject({ success: true, scopedToSelectedDoctor: true });
    expect(res.services.map((s: any) => s.id)).toEqual([SVC_A]);
    expect(res.guidance).toContain(
      'ONLY the services assigned to the selected doctor',
    );
  });

  it('a doctor with no assigned services: an empty list and an honest instruction, no fallback', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [],
      staffId: DOC_A,
    });
    discovery.listBranchServices.mockResolvedValue([]);

    const res = await call('list_branch_services', {});

    expect(discovery.listBranchServices).toHaveBeenCalledTimes(1);
    expect(res.services).toEqual([]);
    expect(res.guidance).toContain('no services available for online booking');
  });

  it('without a selected doctor the whole branch is listed, as before', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [],
    });
    discovery.listBranchServices.mockResolvedValue([]);

    const res = await call('list_branch_services', {});

    expect(discovery.listBranchServices).toHaveBeenCalledWith(
      'clinic',
      'b1',
      {},
    );
    expect(res).not.toHaveProperty('scopedToSelectedDoctor');
  });

  it('select_doctor before any service records the doctor', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [],
    });
    discovery.listBranchDoctors.mockResolvedValue([{ id: DOC_A }]);

    expect(await call('select_doctor', { staffId: DOC_A })).toEqual({
      success: true,
      staffId: DOC_A,
    });
    expect(bookingContext.patchSelection).toHaveBeenLastCalledWith('t1', 'c1', {
      selectedDoctorId: DOC_A,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('select_doctor clears a service the new doctor was not assigned, and tells the model', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [SVC_A],
    });
    discovery.listBranchDoctors.mockImplementation(
      async (_t: string, _b: string, f?: any) =>
        f?.serviceIds ? [{ id: DOC_A }] : [{ id: DOC_A }, { id: DOC_B }],
    );

    const res = await call('select_doctor', { staffId: DOC_B });

    expect(discovery.listBranchDoctors).toHaveBeenCalledWith('clinic', 'b1', {
      serviceIds: [SVC_A],
      configuredOnly: true,
    });
    expect(res).toMatchObject({
      success: true,
      staffId: DOC_B,
      servicesCleared: true,
    });
    expect(bookingContext.patchSelection).toHaveBeenLastCalledWith('t1', 'c1', {
      selectedDoctorId: DOC_B,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
    });
  });

  it('select_service keeps the doctor only when they were assigned the service', async () => {
    const { call, discovery, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue({
      tenantId: 'clinic',
      branchId: 'b1',
      serviceIds: [],
      staffId: DOC_A,
    });
    discovery.listBranchServices.mockResolvedValue([{ id: SVC_A }]);
    discovery.listBranchDoctors.mockResolvedValue([]);

    const res = await call('select_service', { serviceIds: [SVC_A] });

    expect(discovery.listBranchDoctors).toHaveBeenCalledWith('clinic', 'b1', {
      serviceIds: [SVC_A],
      configuredOnly: true,
    });
    expect(res).toMatchObject({ success: true, doctorCleared: true });
  });

  it('book_public_appointment cannot bypass the backend assignment check', async () => {
    const { call, bookingContext, appointments } = build();
    bookingContext.requireContext.mockRejectedValue(
      new AppError(ErrorCode.PROVIDER_NOT_COMPATIBLE, {
        message:
          'The selected doctor does not offer one or more of the selected services.',
      }),
    );

    const res = await call('book_public_appointment', {
      fullName: 'Visitor',
      phone: '+966512345678',
    });

    expect(res.success).toBe(false);
    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      't1',
      'c1',
      GUEST.principal,
      'book',
    );
    expect(appointments.create).not.toHaveBeenCalled();
  });
});
