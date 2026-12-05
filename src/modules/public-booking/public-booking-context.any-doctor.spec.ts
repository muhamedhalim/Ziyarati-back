import { PublicBookingContextService } from './public-booking-context.service';

/**
 * Spec 022 (T040) — "any available doctor" satisfies the doctor step only for the callers that
 * opt in (the step-by-step flow's availability and slot calls). Everything else — the AI tools,
 * confirm — still needs a concrete doctor, so no existing path can book without one.
 */
describe('PublicBookingContextService.requireContext — any available doctor', () => {
  const PRINCIPAL = {
    id: 'g',
    tenantId: 'guest',
    roles: [],
    permissions: [],
    guest: true,
  };

  function build(session: Record<string, unknown>) {
    const dataSource = {
      query: jest.fn().mockResolvedValue([{ tenant_id: 'clinic-a' }]),
    };
    const access = { assertAccess: jest.fn().mockResolvedValue(undefined) };
    const sessions = {
      get: jest.fn().mockResolvedValue(session),
      patch: jest.fn(),
    };
    return new PublicBookingContextService(
      dataSource as never,
      access as never,
      sessions as never,
      {} as never,
    );
  }

  const ANY = {
    selectedBranchId: 'b1',
    selectedServiceIds: ['s1'],
    selectedDoctorMode: 'ANY',
  };

  it('needs a doctor for callers that did not opt in', async () => {
    await expect(
      build(ANY).requireContext('guest', 'c1', PRINCIPAL as never, 'doctor'),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
  });

  it('accepts the mode for opted-in callers and reports it', async () => {
    await expect(
      build(ANY).requireContext('guest', 'c1', PRINCIPAL as never, 'doctor', {
        allowAnyDoctor: true,
      }),
    ).resolves.toMatchObject({
      tenantId: 'clinic-a',
      branchId: 'b1',
      doctorMode: 'ANY',
      staffId: undefined,
    });
  });

  it('past the slot step a concrete doctor is required whatever the mode', async () => {
    await expect(
      build({ ...ANY, selectedStartAt: '2026-09-01T07:00:00Z' }).requireContext(
        'guest',
        'c1',
        PRINCIPAL as never,
        'book',
        { allowAnyDoctor: true },
      ),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });

    await expect(
      build({
        ...ANY,
        selectedStartAt: '2026-09-01T07:00:00Z',
        selectedDoctorId: 'd2',
      }).requireContext('guest', 'c1', PRINCIPAL as never, 'book'),
    ).resolves.toMatchObject({ staffId: 'd2', doctorMode: 'ANY' });
  });

  it('a specific-doctor selection carries no mode', async () => {
    const ctx = await build({
      selectedBranchId: 'b1',
      selectedServiceIds: ['s1'],
      selectedDoctorId: 'd1',
    }).requireContext('guest', 'c1', PRINCIPAL as never, 'doctor');
    expect(ctx).not.toHaveProperty('doctorMode');
  });
});
