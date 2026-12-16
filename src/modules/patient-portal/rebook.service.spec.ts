import { RebookService } from './rebook.service';

/**
 * Spec 022 (T070, contracts/public-booking-v2.md §4) — one-click rebook. The selection calls are
 * `PublicBookingFlowService`'s (their own specs); this pins what rebook adds: only the caller's own
 * past visit, each way the visit can no longer be booked, what is reported as changed, and that a
 * fresh selection is all that is written.
 */
describe('RebookService.rebook', () => {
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
  const APPT = '33333333-3333-4333-8333-333333333333';
  const VISIT = {
    id: APPT,
    tenantId: 'tenant-1',
    status: 'COMPLETED',
    staffId: 'staff-1',
    branchId: 'branch-1',
  };

  function build(
    over: {
      visit?: Record<string, unknown> | null;
      lines?: Array<{ serviceId: string; price: string | null }>;
      offered?: Array<{ id: string; name: string; price: number | null }>;
      currency?: string | null;
      doctors?: Array<{ id: string }>;
      selectClinic?: jest.Mock;
      selectBranch?: jest.Mock;
    } = {},
  ) {
    const visit = over.visit === undefined ? VISIT : over.visit;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('patient_customer_links')) return visit ? [visit] : [];
      if (sql.includes('appointment_services'))
        return over.lines ?? [{ serviceId: 'svc-1', price: '200.00' }];
      if (sql.includes('"tenants"'))
        return [
          {
            name: 'Noor Dental',
            slug: 'noor-dental',
            currency: over.currency ?? null,
          },
        ];
      if (sql.includes('"branches"')) return [{ name: 'Olaya' }];
      if (sql.includes('staff_profiles'))
        return [{ name: 'Dr. Amal', slug: 'dr-amal' }];
      return [];
    });
    const flow = {
      selectClinic: over.selectClinic ?? jest.fn().mockResolvedValue(undefined),
      selectBranch: over.selectBranch ?? jest.fn().mockResolvedValue(undefined),
      listServices: jest
        .fn()
        .mockResolvedValue(
          over.offered ?? [{ id: 'svc-1', name: 'Cleaning', price: 200 }],
        ),
      selectService: jest.fn().mockResolvedValue(undefined),
      listDoctors: jest
        .fn()
        .mockResolvedValue(over.doctors ?? [{ id: 'staff-1' }]),
      selectDoctor: jest.fn().mockResolvedValue(undefined),
      selectAnyDoctor: jest.fn().mockResolvedValue(undefined),
    };
    const service = new RebookService({ query } as never, flow as never);
    return { service, flow, query };
  }

  const reasons = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      const err = e as { getResponse?: () => unknown; publicContext?: unknown };
      return JSON.stringify(err);
    }
    return null;
  };

  it('writes the same clinic, branch, services and doctor — nothing else — and reports no change', async () => {
    const { service, flow } = build();
    const out = await service.rebook(ME, SESSION, APPT);
    const g = ['guest-tenant', 'conv-1', SESSION.principal];
    expect(flow.selectClinic).toHaveBeenCalledWith(...g, 'tenant-1');
    expect(flow.selectBranch).toHaveBeenCalledWith(...g, 'branch-1');
    expect(flow.selectService).toHaveBeenCalledWith(...g, ['svc-1']);
    expect(flow.selectDoctor).toHaveBeenCalledWith(...g, 'staff-1');
    expect(flow.selectAnyDoctor).not.toHaveBeenCalled();
    expect(out.changed).toEqual([]);
    expect(out.selection).toEqual({
      clinic: { name: 'Noor Dental', slug: 'noor-dental' },
      branch: { name: 'Olaya' },
      services: [
        { id: 'svc-1', name: 'Cleaning', price: 200, currency: 'SAR' },
      ],
      doctor: { name: 'Dr. Amal', slug: 'dr-amal' },
      doctorMode: 'SPECIFIC',
    });
    // No time, no notes, no price of the old visit in the answer.
    expect(JSON.stringify(out)).not.toMatch(/startAt|notes/);
  });

  // Architecture audit S-01: the shown currency is the clinic's own, not a literal.
  it("shows the clinic's own currency, and the platform default when it has none", async () => {
    const aed = await build({ currency: ' AED ' }).service.rebook(
      ME,
      SESSION,
      APPT,
    );
    expect(aed.selection.services[0].currency).toBe('AED');
    const unset = await build({ currency: null }).service.rebook(
      ME,
      SESSION,
      APPT,
    );
    expect(unset.selection.services[0].currency).toBe('SAR');
  });

  it("reports a price change and shows today's price, not the old one", async () => {
    const { service } = build({
      offered: [{ id: 'svc-1', name: 'Cleaning', price: 250 }],
    });
    const out = await service.rebook(ME, SESSION, APPT);
    expect(out.changed).toEqual(['PRICE']);
    expect(out.selection.services[0].price).toBe(250);
  });

  it('a doctor who no longer performs these services: any available doctor, and says so', async () => {
    const { service, flow } = build({ doctors: [{ id: 'staff-9' }] });
    const out = await service.rebook(ME, SESSION, APPT);
    expect(out.changed).toEqual(['DOCTOR_UNAVAILABLE']);
    expect(out.selection.doctorMode).toBe('ANY');
    expect(out.selection.doctor).toBeNull();
    expect(flow.selectAnyDoctor).toHaveBeenCalled();
    expect(flow.selectDoctor).not.toHaveBeenCalled();
  });

  it('a visit that had no doctor books any available doctor without a change notice', async () => {
    const { service } = build({ visit: { ...VISIT, staffId: null } });
    const out = await service.rebook(ME, SESSION, APPT);
    expect(out.changed).toEqual([]);
    expect(out.selection.doctorMode).toBe('ANY');
  });

  it('a service that is no longer offered is dropped and reported; the rest is kept', async () => {
    const { service, flow } = build({
      lines: [
        { serviceId: 'svc-1', price: '200.00' },
        { serviceId: 'svc-2', price: '100.00' },
      ],
    });
    const out = await service.rebook(ME, SESSION, APPT);
    expect(out.changed).toEqual(['SERVICE_REMOVED']);
    expect(flow.selectService).toHaveBeenCalledWith(
      'guest-tenant',
      'conv-1',
      SESSION.principal,
      ['svc-1'],
    );
  });

  it.each([
    [
      'clinic no longer listed',
      { selectClinic: jest.fn().mockRejectedValue(new Error('404')) },
      'CLINIC_UNLISTED',
    ],
    [
      'branch no longer active',
      { selectBranch: jest.fn().mockRejectedValue(new Error('404')) },
      'BRANCH_INACTIVE',
    ],
    ['every service gone', { offered: [] }, 'SERVICE_INACTIVE'],
    ['no doctor at all', { doctors: [] }, 'NO_DOCTOR_AVAILABLE'],
    [
      'visit still upcoming',
      { visit: { ...VISIT, status: 'CONFIRMED' } },
      'STILL_UPCOMING',
    ],
    [
      'visit without a branch',
      { visit: { ...VISIT, branchId: null } },
      'BRANCH_INACTIVE',
    ],
  ])('409 NOT_REBOOKABLE: %s', async (_name, over, reason) => {
    const { service } = build(over as never);
    const err = await reasons(service.rebook(ME, SESSION, APPT));
    expect(err).toContain('NOT_REBOOKABLE');
    expect(err).toContain(reason as string);
  });

  it("a visit that is not the caller's, or not an id, is a 404 and writes nothing", async () => {
    const foreign = build({ visit: null });
    await expect(
      service(foreign).rebook(ME, SESSION, APPT),
    ).rejects.toMatchObject({
      message: expect.stringContaining('not found'),
    });
    expect(foreign.flow.selectClinic).not.toHaveBeenCalled();
    const bad = build();
    await expect(
      service(bad).rebook(ME, SESSION, "x'; --"),
    ).rejects.toBeDefined();
    expect(bad.query).not.toHaveBeenCalled();
  });

  function service(b: { service: RebookService }) {
    return b.service;
  }
});
