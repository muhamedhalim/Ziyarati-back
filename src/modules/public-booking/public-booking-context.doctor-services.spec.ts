import { PublicBookingContextService } from './public-booking-context.service';

/**
 * The last line of defence for BOTH public booking paths (the step-by-step sheet's confirm and
 * the assistant's `book_public_appointment`, guest hand-off included): `requireContext('book')`
 * refuses a doctor/service pair the clinic did not assign, whatever the earlier selection calls
 * recorded. And the pinned booking block tells the assistant which stage it is at, so it
 * continues instead of restarting.
 */

const PRINCIPAL = { id: 'g', tenantId: 'guest', guest: true } as never;
const SESSION = {
  selectedBranchId: 'b1',
  selectedServiceIds: ['s1'],
  selectedDoctorId: 'd1',
  selectedStartAt: '2030-09-01T07:00:00Z',
};

function build(
  session: Record<string, unknown>,
  { assigned }: { assigned: boolean },
) {
  const query = jest.fn().mockImplementation(async (sql: string) => {
    if (
      sql.includes('FROM staff_profiles sp') &&
      sql.includes('staff_services')
    )
      return assigned ? [{ '?column?': 1 }] : [];
    // resolveTenantFromBranch
    return [{ tenant_id: 'clinic-a' }];
  });
  const service = new PublicBookingContextService(
    { query } as never,
    { assertAccess: jest.fn().mockResolvedValue(undefined) } as never,
    { get: jest.fn().mockResolvedValue(session) } as never,
    {} as never,
  );
  return { service, query };
}

describe('requireContext("book") — doctor/service assignment', () => {
  it('refuses to book a doctor for a service the clinic did not assign them', async () => {
    const { service, query } = build(SESSION, { assigned: false });

    await expect(
      service.requireContext('guest', 'c1', PRINCIPAL, 'book'),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_COMPATIBLE',
    });

    const check = query.mock.calls.find(([sql]: [string]) =>
      sql.includes('staff_services'),
    );
    expect(check).toBeDefined();
    // Ids come from the server-owned session and the branch's real owner — never a caller.
    expect(check![1]).toEqual(['d1', 'clinic-a', ['s1']]);
  });

  it('books an assigned pair', async () => {
    const { service } = build(SESSION, { assigned: true });

    await expect(
      service.requireContext('guest', 'c1', PRINCIPAL, 'book'),
    ).resolves.toMatchObject({ staffId: 'd1', serviceIds: ['s1'] });
  });

  it('runs only at the booking step — selection and availability reads are unaffected', async () => {
    const { service, query } = build(SESSION, { assigned: false });

    await service.requireContext('guest', 'c1', PRINCIPAL, 'slot');

    expect(
      query.mock.calls.some(([sql]: [string]) =>
        sql.includes('staff_services'),
      ),
    ).toBe(false);
  });
});

describe('describeSelection — continues from the current booking stage', () => {
  const BRANCH = {
    id: 'b1',
    name: 'Olaya',
    address: null,
    tenant_id: 'clinic-a',
    city: null,
    timezone: 'Asia/Riyadh',
  };

  function describeWith(session: Record<string, unknown>) {
    const query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM branches b')) return [BRANCH];
      if (sql.includes('FROM tenants t')) return [{ name: 'Smile Clinic' }];
      if (sql.includes('FROM services')) return [{ name: 'Cleaning' }];
      if (sql.includes('FROM staff_profiles'))
        return [{ name: 'Dr. Sara', title: null }];
      return [];
    });
    const service = new PublicBookingContextService(
      { query } as never,
      { assertAccess: jest.fn().mockResolvedValue(undefined) } as never,
      { get: jest.fn().mockResolvedValue(session) } as never,
      {} as never,
    );
    return service.describeSelection('guest', 'c1', PRINCIPAL);
  }

  it('doctor chosen, no service: help choose from that doctor’s assigned services, never re-ask', async () => {
    const block = await describeWith({
      selectedBranchId: 'b1',
      selectedDoctorId: 'd1',
    });
    expect(block).toContain('doctor: Dr. Sara');
    expect(block).toContain(
      'ONLY the services this clinic assigned to this doctor',
    );
    expect(block).toContain(
      'Do NOT ask for the clinic, branch or doctor again',
    );
  });

  it('doctor and service chosen: go straight to availability', async () => {
    const block = await describeWith({
      selectedBranchId: 'b1',
      selectedDoctorId: 'd1',
      selectedServiceIds: ['s1'],
    });
    expect(block).toContain('services: Cleaning');
    expect(block).toContain('go straight to search_public_availability');
  });

  it('everything chosen: confirm and book, ask for nothing again', async () => {
    const block = await describeWith({
      selectedBranchId: 'b1',
      selectedDoctorId: 'd1',
      selectedServiceIds: ['s1'],
      selectedStartAt: '2030-09-01T07:00:00Z',
    });
    // Saudi wall time first (07:00Z == 10:00 Riyadh); the instant is kept only as a reference.
    expect(block).toContain('slot: 2030-09-01 at 10:00 AM (10:00) local clinic time');
    expect(block).toContain('internal instant 2030-09-01T07:00:00Z');
    expect(block).toContain('are ALL selected');
  });

  it('service chosen, no doctor: offer the doctors who perform it', async () => {
    const block = await describeWith({
      selectedBranchId: 'b1',
      selectedServiceIds: ['s1'],
    });
    expect(block).toContain('call list_branch_doctors');
  });
});
