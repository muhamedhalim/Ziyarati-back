import { PublicBookingFlowService } from './public-booking-flow.service';
import { SESSION_UNSET } from '../ai-orchestrator/conversation-session.service';

/**
 * Doctor-first booking (a doctor's own "Book" button) and doctor-specific services: the services
 * offered for a selected doctor are exactly the ones the clinic assigned in its team-member
 * configuration (`staff_services`), never every branch service as a fallback, and the
 * session never holds a doctor/service pair the clinic did not configure.
 *
 * The SQL that answers "which services are assigned to this doctor" is exercised against real
 * Postgres in `test/public-booking-doctor-services.e2e-spec.ts`; here the discovery layer is a
 * mock and these specs pin which question the flow asks it, and what it records.
 */

const TENANT = 'clinic-a';
const CONV = 'conv-1';
const PRINCIPAL = {
  id: 'guest-1',
  tenantId: 'guest-tenant',
  roles: [],
  permissions: [],
  guest: true as const,
};
const DOC_A = 'doc-a';
const DOC_B = 'doc-b';
const SVC_A = 'svc-a';
const SVC_B = 'svc-b';

function build() {
  const bookingContext = {
    getSelection: jest.fn(),
    patchSelection: jest.fn().mockResolvedValue(undefined),
    resolveTenantFromBranch: jest.fn().mockResolvedValue(TENANT),
    requireContext: jest.fn(),
  };
  // A tiny fake of the discovery layer: Doctor A is assigned SVC_A, Doctor B is assigned SVC_B,
  // Doctor C (no assignments) performs nothing on the public surfaces.
  const assigned: Record<string, string[]> = {
    [DOC_A]: [SVC_A],
    [DOC_B]: [SVC_B],
    'doc-c': [],
  };
  const branchServices = [
    { id: SVC_A, name: 'Cleaning' },
    { id: SVC_B, name: 'Whitening' },
  ];
  const discovery = {
    clinicDetail: jest.fn(),
    listBranchServices: jest.fn(
      (_t: string, _b: string, opts: { staffId?: string } = {}) =>
        Promise.resolve(
          opts.staffId
            ? branchServices.filter((s) =>
                (assigned[opts.staffId!] ?? []).includes(s.id),
              )
            : branchServices,
        ),
    ),
    listBranchDoctors: jest.fn(
      (
        _t: string,
        _b: string,
        filter: { serviceIds?: string[]; configuredOnly?: boolean } = {},
      ) =>
        Promise.resolve(
          Object.keys(assigned)
            .filter(
              (id) =>
                !filter.serviceIds?.length ||
                filter.serviceIds.every((s) => assigned[id].includes(s)),
            )
            .map((id) => ({ id })),
        ),
    ),
  };
  const service = new PublicBookingFlowService(
    bookingContext as never,
    discovery as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, bookingContext, discovery };
}

const ctx = (extra: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  branchId: 'branch-1',
  serviceIds: [] as string[],
  ...extra,
});

describe('doctor-specific services (GET /public/booking/services)', () => {
  it('Doctor A sees only the services assigned to Doctor A', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_A }));

    const list = await service.listServices(TENANT, CONV, PRINCIPAL);

    expect(list.map((s) => s.id)).toEqual([SVC_A]);
    expect(discovery.listBranchServices).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { byCategory: true, bookableOnly: true, staffId: DOC_A },
    );
  });

  it('Doctor B sees only the services assigned to Doctor B', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_B }));

    const list = await service.listServices(TENANT, CONV, PRINCIPAL);

    expect(list.map((s) => s.id)).toEqual([SVC_B]);
  });

  it('a doctor with no assigned services gets an empty list — never every branch service', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: 'doc-c' }));

    const list = await service.listServices(TENANT, CONV, PRINCIPAL);

    expect(list).toEqual([]);
    // The doctor scope is always passed; there is no unscoped retry.
    expect(discovery.listBranchServices).toHaveBeenCalledTimes(1);
    expect(discovery.listBranchServices).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { byCategory: true, bookableOnly: true, staffId: 'doc-c' },
    );
  });

  it('lists the whole branch with no doctor selected, under "any doctor", or when asked for scope=branch', async () => {
    const { service, bookingContext, discovery } = build();

    bookingContext.requireContext.mockResolvedValue(ctx());
    await service.listServices(TENANT, CONV, PRINCIPAL);
    bookingContext.requireContext.mockResolvedValue(
      ctx({ staffId: DOC_A, doctorMode: 'ANY' }),
    );
    await service.listServices(TENANT, CONV, PRINCIPAL);
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_A }));
    await service.listServices(TENANT, CONV, PRINCIPAL, 'branch');

    for (const call of discovery.listBranchServices.mock.calls) {
      expect(call).toEqual([
        TENANT,
        'branch-1',
        { byCategory: true, bookableOnly: true },
      ]);
    }
  });

  it('needs only a branch — a doctor can be chosen before any service', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_A }));
    await service.listServices(TENANT, CONV, PRINCIPAL);
    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      TENANT,
      CONV,
      PRINCIPAL,
      'branch',
      {},
    );
  });
});

describe('doctor-first selection (POST /public/booking/select/doctor)', () => {
  it('records a doctor of the branch before any service is chosen', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(ctx());

    await service.selectDoctor(TENANT, CONV, PRINCIPAL, DOC_A);

    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      TENANT,
      CONV,
      PRINCIPAL,
      'branch',
      {},
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedDoctorId: DOC_A,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('keeps an already-selected service the new doctor is assigned', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(
      ctx({ serviceIds: [SVC_A] }),
    );

    await service.selectDoctor(TENANT, CONV, PRINCIPAL, DOC_A);

    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { serviceIds: [SVC_A], configuredOnly: true },
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(
      TENANT,
      CONV,
      expect.not.objectContaining({ selectedServiceIds: expect.anything() }),
    );
  });

  it('changing the doctor clears only the service the new doctor does not offer (and the stale time)', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(
      ctx({
        serviceIds: [SVC_A],
        staffId: DOC_A,
        startAt: '2030-01-01T09:00:00Z',
      }),
    );

    await service.selectDoctor(TENANT, CONV, PRINCIPAL, DOC_B);

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedDoctorId: DOC_B,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
    });
  });

  it('refuses a doctor who is not bookable at the branch, recording nothing', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(ctx());

    await expect(
      service.selectDoctor(TENANT, CONV, PRINCIPAL, 'doc-elsewhere'),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    expect(bookingContext.patchSelection).not.toHaveBeenCalled();
  });
});

describe('service after a doctor (POST /public/booking/select/service)', () => {
  it('keeps the selected doctor when they are assigned the service (no reset to the doctor step)', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_A }));

    await service.selectService(TENANT, CONV, PRINCIPAL, [SVC_A]);

    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { serviceIds: [SVC_A], configuredOnly: true },
    );
    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedServiceIds: [SVC_A],
      selectedCategoryId: SESSION_UNSET,
    });
  });

  it('never keeps a doctor alongside a service they were not assigned', async () => {
    const { service, bookingContext } = build();
    bookingContext.requireContext.mockResolvedValue(ctx({ staffId: DOC_A }));

    await service.selectService(TENANT, CONV, PRINCIPAL, [SVC_B]);

    expect(bookingContext.patchSelection).toHaveBeenCalledWith(TENANT, CONV, {
      selectedServiceIds: [SVC_B],
      selectedCategoryId: SESSION_UNSET,
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });
});

describe('doctor list scope (GET /public/booking/doctors)', () => {
  it('by default lists only doctors assigned every selected service', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(
      ctx({ serviceIds: [SVC_B] }),
    );

    const list = await service.listDoctors(TENANT, CONV, PRINCIPAL);

    expect(list.map((d) => d.id)).toEqual([DOC_B]);
    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
      { serviceIds: [SVC_B], configuredOnly: true },
    );
  });

  it('scope=branch lists every doctor of the branch, for choosing the doctor first', async () => {
    const { service, bookingContext, discovery } = build();
    bookingContext.requireContext.mockResolvedValue(ctx());

    await service.listDoctors(TENANT, CONV, PRINCIPAL, 'branch');

    expect(bookingContext.requireContext).toHaveBeenCalledWith(
      TENANT,
      CONV,
      PRINCIPAL,
      'branch',
      {},
    );
    expect(discovery.listBranchDoctors).toHaveBeenCalledWith(
      TENANT,
      'branch-1',
    );
  });
});
