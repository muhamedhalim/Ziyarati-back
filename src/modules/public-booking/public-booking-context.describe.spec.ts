import { PublicBookingContextService } from './public-booking-context.service';

/**
 * `describeSelection` — the block pinned into every public turn's prompt.
 *
 * It exists because a tool result lives for exactly one turn: only USER and
 * ASSISTANT rows are persisted to `ai_messages`, so the ids recorded by the
 * `select_*` tools were never visible to the model again. This is what finally
 * shows them — and the reason it can be trusted is that it echoes NOTHING. Every
 * id is re-read through the same eligibility predicate the booking itself uses,
 * so these tests assert on the SQL that is actually issued, not on the session
 * that was handed in.
 */

const CONV_TENANT = 'guest-discovery-tenant';
const CONV = 'conv-1';
const PRINCIPAL = { id: 'guest-sub', guest: true } as never;

/** Routes each of `describeSelection`'s reads to a scripted answer. */
interface Rows {
  branch?: Record<string, unknown>[];
  clinic?: Record<string, unknown>[];
  city?: Record<string, unknown>[];
  services?: Record<string, unknown>[];
  doctor?: Record<string, unknown>[];
}

function build(session: Record<string, unknown>, rows: Rows = {}) {
  const query = jest.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('FROM branches b')) return rows.branch ?? [];
    if (sql.includes('FROM tenants t')) return rows.clinic ?? [];
    if (sql.includes('FROM cities')) return rows.city ?? [];
    if (sql.includes('FROM services')) return rows.services ?? [];
    if (sql.includes('FROM staff_profiles')) return rows.doctor ?? [];
    return [];
  });
  const service = new PublicBookingContextService(
    { query } as never,
    { assertAccess: jest.fn().mockResolvedValue(undefined) } as never,
    { get: jest.fn().mockResolvedValue(session) } as never,
    {} as never,
  );
  return {
    describe: () => service.describeSelection(CONV_TENANT, CONV, PRINCIPAL),
    query,
  };
}

const BRANCH = {
  id: 'branch-1',
  name: 'Olaya',
  address: 'King Fahd Rd',
  tenant_id: 'clinic-a',
  city: 'الرياض',
};

describe('PublicBookingContextService — a visible clinic that cannot take online bookings (owner decision 2026-12-09)', () => {
  it('keeps the clinic AND its branch in the context block, and tells the model booking there is unavailable', async () => {
    const { describe: run, query } = build(
      { selectedClinicId: 'clinic-a', selectedBranchId: 'branch-1' },
      {
        branch: [BRANCH],
        clinic: [{ name: 'Locked Clinic', booking_open: false }],
      },
    );
    const block = (await run())!;
    expect(block).toContain('clinic: Locked Clinic (id clinic-a)');
    expect(block).toContain('branch: Olaya');
    expect(block).toContain('clinic online booking: NOT AVAILABLE');
    expect(block).not.toContain('CONFIRMED by the database');
    expect(block).toMatch(
      /Do NOT call select_branch, search_public_availability, select_slot or book_public_appointment/,
    );
    expect(block).not.toMatch(/CLEARED/);
    // No billing state ever reaches a prompt an anonymous visitor's turn is answered from.
    expect(block).not.toMatch(/subscri|billing|quota|plan\b|trial|payment/i);
    // Visibility reads: the lock is selected as a flag, never applied as a filter.
    for (const [sql] of query.mock.calls as [string][]) {
      if (sql.includes('FROM tenants t') || sql.includes('FROM branches b'))
        expect(sql).toContain('visible while locked');
    }
  });

  it('an open clinic is still reported as CONFIRMED bookable', async () => {
    const { describe: run } = build(
      { selectedClinicId: 'clinic-a' },
      { clinic: [{ name: 'Open Clinic', booking_open: true }] },
    );
    const block = (await run())!;
    expect(block).toContain('clinic bookability: CONFIRMED by the database');
    expect(block).not.toContain('NOT AVAILABLE');
  });

  it('the booking pipeline refuses it with ONLINE_BOOKING_UNAVAILABLE; an unknown branch is still a plain 404', async () => {
    const locked = build(
      {},
      { branch: [{ tenant_id: 'clinic-a', booking_open: false }] },
    );
    const svc = (locked as unknown as { describe: unknown; query: jest.Mock })
      .query;
    const service = new PublicBookingContextService(
      { query: svc } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      service.resolveTenantFromBranch('branch-1'),
    ).rejects.toMatchObject({
      code: 'ONLINE_BOOKING_UNAVAILABLE',
    });
    const [sql] = svc.mock.calls[0] as [string];
    expect(sql).toMatch(/AS booking_open/);

    const open = build(
      {},
      { branch: [{ tenant_id: 'clinic-b', booking_open: true }] },
    );
    const service2 = new PublicBookingContextService(
      { query: open.query } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(service2.resolveTenantFromBranch('branch-2')).resolves.toBe(
      'clinic-b',
    );

    const none = build({}, { branch: [] });
    const service3 = new PublicBookingContextService(
      { query: none.query } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      service3.resolveTenantFromBranch('branch-x'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('PublicBookingContextService.describeSelection', () => {
  it("states today's date even before anything has been selected", async () => {
    // The model has no clock. Asked for "tomorrow" it produced a date from its
    // training data — observed live as an availability lookup for 2023-10-29,
    // which returned nothing and was reported as "no appointments available".
    // A relative date can be the visitor's very first words, so the date is
    // stated from turn one.
    const f = build({ guestSubject: 'guest-sub' });

    const block = await f.describe();

    expect(block).toMatch(/today: \d{4}-\d{2}-\d{2}/);
    expect(block).toMatch(/never from memory/);
    expect(block).toMatch(/Nothing has been selected yet/);
  });

  it("uses the session's own timezone for that date", async () => {
    const f = build({ timezone: 'Asia/Riyadh' });

    await expect(f.describe()).resolves.toContain('Asia/Riyadh');
  });

  describe('the selected slot is stated in Saudi wall time (12:56 PM was confirmed as 09:56 AM)', () => {
    // 2026-12-13 12:56 Riyadh == 09:56Z — what select_slot stores.
    const SLOT = '2026-12-13T09:56:00.000Z';

    it('states 12:56 PM, never the UTC hour as a time to tell the visitor', async () => {
      const f = build(
        { selectedBranchId: 'branch-1', selectedStartAt: SLOT },
        {
          branch: [{ ...BRANCH, timezone: 'Asia/Riyadh' }],
          clinic: [{ name: 'noor' }],
        },
      );
      const block = (await f.describe())!;
      const slotLine = block.split('\n').find((l) => l.startsWith('- slot:'))!;
      expect(slotLine).toContain('2026-12-13 at 12:56 PM (12:56)');
      expect(slotLine).toContain('never read hours from it');
      expect(slotLine).not.toMatch(/09:56(?!:00\.000Z)/);
      expect(slotLine).not.toMatch(/UTC/);
    });

    it('is the same whatever the visitor device zone is', async () => {
      const f = build(
        {
          selectedBranchId: 'branch-1',
          selectedStartAt: SLOT,
          timezone: 'Pacific/Kiritimati',
        },
        {
          branch: [{ ...BRANCH, timezone: 'Asia/Riyadh' }],
          clinic: [{ name: 'noor' }],
        },
      );
      expect(await f.describe()).toContain('2026-12-13 at 12:56 PM');
    });
  });

  it("prefers the BRANCH's timezone over the visitor's once a branch is selected", async () => {
    // The availability engine reads every `date` as the BRANCH's local calendar
    // date. Resolving "tomorrow" against the visitor's browser zone instead put
    // the two a day apart whenever they sat on opposite sides of midnight — the
    // model then asked for a day the patient never meant and was told there was
    // nothing free.
    const f = build(
      { selectedBranchId: 'branch-1', timezone: 'America/New_York' },
      {
        branch: [{ ...BRANCH, timezone: 'Asia/Riyadh' }],
        clinic: [{ name: 'noor' }],
      },
    );

    const block = await f.describe();

    expect(block).toContain('Asia/Riyadh');
    expect(block).not.toContain('America/New_York');
  });

  it("never uses the visitor's device timezone, even before a branch is selected (Saudi time is the platform clock)", async () => {
    const f = build({ timezone: 'America/New_York' });

    const block = await f.describe();
    expect(block).toContain('Asia/Riyadh');
    expect(block).not.toContain('America/New_York');
  });

  it('falls back to Asia/Riyadh rather than failing on an unusable timezone', async () => {
    const f = build({ timezone: 'Not/AZone' });

    const block = await f.describe();

    expect(block).toMatch(/today: \d{4}-\d{2}-\d{2}/);
  });

  it('states the clinic, its branch and where that branch is', async () => {
    const f = build(
      { selectedClinicId: 'clinic-a', selectedBranchId: 'branch-1' },
      { branch: [BRANCH], clinic: [{ name: 'Al Noor Medical' }] },
    );

    const block = await f.describe();

    expect(block).toContain('clinic: Al Noor Medical (id clinic-a)');
    expect(block).toContain('branch: Olaya');
    expect(block).toContain('الرياض');
    expect(block).toContain('King Fahd Rd');
  });

  it("states that bookability is the database's verdict, not the conversation's", async () => {
    // "Do not rely on Knowledge to prove that the clinic is available for
    // booking" — the block says where the verdict came from, so the model has
    // no reason to go looking for a second opinion.
    const f = build(
      { selectedClinicId: 'clinic-a' },
      { clinic: [{ name: 'Al Noor Medical' }] },
    );

    const block = await f.describe();

    expect(block).toMatch(/clinic bookability: CONFIRMED by the database/);
    expect(block).toMatch(/public booking enabled/);
  });

  it('tells the model the discovery steps are done and not to repeat them', async () => {
    // The literal ask: "Do not re-enter list_cities or rediscover the clinic
    // from scratch in every turn if the clinic has already been selected."
    const f = build(
      { selectedClinicId: 'clinic-a', selectedBranchId: 'branch-1' },
      { branch: [BRANCH], clinic: [{ name: 'Al Noor Medical' }] },
    );

    const block = await f.describe();

    expect(block).toMatch(/Do NOT call list_cities or search_clinics again/);
    expect(block).toMatch(/list_branch_services/);
  });

  it('re-proves the clinic every turn, so a mid-conversation opt-out drops out immediately', async () => {
    // The session still records the clinic; the database no longer accepts it
    // (opted out, deactivated or soft-deleted). It must be reported as CLEARED
    // rather than carried forward on the strength of what was recorded earlier.
    const f = build({ selectedClinicId: 'clinic-a' }, { clinic: [] });

    const block = await f.describe();

    expect(block).toContain('CLEARED');
    expect(block).toContain('clinic');
    expect(block).not.toContain('CONFIRMED');
  });

  it("never trusts the recorded clinic over the branch's real owner", async () => {
    // The pair can only diverge if something wrote a selection it did not
    // validate. Reporting half of it would be worse than reporting none.
    const f = build(
      { selectedClinicId: 'clinic-b', selectedBranchId: 'branch-1' },
      { branch: [BRANCH], clinic: [{ name: 'Clinic B' }] },
    );

    await expect(f.describe()).resolves.toBeNull();
  });

  it("scopes the service and doctor lookups to the branch's owning tenant", async () => {
    // Tenant isolation: the names shown are read under the tenant the DATABASE
    // says owns the branch, never under the conversation's own tenant and never
    // under an id the session merely claimed.
    const f = build(
      {
        selectedClinicId: 'clinic-a',
        selectedBranchId: 'branch-1',
        selectedServiceIds: ['svc-1'],
        selectedDoctorId: 'staff-1',
      },
      {
        branch: [BRANCH],
        clinic: [{ name: 'Al Noor Medical' }],
        services: [{ name: 'Consultation' }],
        doctor: [{ name: 'Dr Sara' }],
      },
    );

    const block = await f.describe();

    expect(block).toContain('services: Consultation');
    expect(block).toContain('doctor: Dr Sara');
    for (const [sql, params] of f.query.mock.calls) {
      if (
        sql.includes('FROM services') ||
        sql.includes('FROM staff_profiles')
      ) {
        expect(params[0]).toBe('clinic-a');
        expect(params[0]).not.toBe(CONV_TENANT);
      }
    }
  });

  it('degrades to no block rather than throwing when the conversation is not accessible', async () => {
    // A context that cannot be produced must not cost the visitor their reply.
    const service = new PublicBookingContextService(
      { query: jest.fn() } as never,
      { assertAccess: jest.fn().mockRejectedValue(new Error('nope')) } as never,
      { get: jest.fn() } as never,
      {} as never,
    );

    await expect(
      service.describeSelection(CONV_TENANT, CONV, PRINCIPAL),
    ).resolves.toBeNull();
  });
});
