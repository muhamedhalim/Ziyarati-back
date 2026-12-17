import { AiToolDispatchService } from './ai-tool-dispatch.service';
import { AI_TOOL } from './ai-tools.constants';

/**
 * F-28, revised — WhatsApp turns no longer keep a "working set".
 *
 * F-28 made every SUCCESSFUL own-clinic lookup on WhatsApp record the branch /
 * doctor it used, so the next turn could continue. It also meant an
 * informational question ("is Dr Sara free on Tuesday?", "where is the North
 * branch?") silently REPLACED the patient's chosen branch or doctor, with no
 * cascade to the service and time chosen for the old one. The booking
 * selection is now owned by the `booking_*` state machine alone
 * (`WhatsappBookingToolHandler`, covered by its own spec); these tools only
 * answer.
 *
 * What these tests hold on to:
 *  - no informational/staff tool writes the selection, on any channel;
 *  - the pinned block (`describeOwnClinicContext`) still opens with today's
 *    date in the clinic's own zone, and never pins a branch this tenant does
 *    not actively have.
 */

const TENANT = 'tenant-a';
const CONV = 'conv-1';
const BRANCH_MAIN = '11111111-1111-4111-8111-111111111111';
const BRANCH_NORTH = '22222222-2222-4222-8222-222222222222';
const DOCTOR_OMAR = '33333333-3333-4333-8333-333333333333';
const DOCTOR_SARA = '44444444-4444-4444-8444-444444444444';

const WHATSAPP_CTX = {
  tenantId: TENANT,
  aiConversationId: CONV,
  actorUserId: 'bot-user-1',
  permissions: [],
  channel: 'WHATSAPP',
} as never;

const call = (name: string, args: Record<string, unknown> = {}) => ({
  id: 'c1',
  name,
  arguments: JSON.stringify(args),
});

function build(
  overrides: {
    session?: Record<string, unknown>;
    branches?: Record<string, unknown>;
    discovery?: Record<string, unknown>;
    patchSelection?: jest.Mock;
    sessionsGet?: jest.Mock;
  } = {},
) {
  const dataSource = {
    query: jest
      .fn()
      .mockImplementation(async (sql: string) =>
        /INSERT INTO ai_tool_calls[\s\S]*RETURNING id/.test(sql)
          ? [{ id: 'claim-1' }]
          : [],
      ),
  };
  const patchSelection =
    overrides.patchSelection ?? jest.fn().mockResolvedValue({});
  const sessionsPatch = jest.fn().mockResolvedValue({});
  const sessionsGet =
    overrides.sessionsGet ??
    jest.fn().mockResolvedValue(overrides.session ?? {});
  const branches = {
    findAll: jest.fn().mockResolvedValue([
      {
        id: BRANCH_MAIN,
        name: 'Main Branch',
        address: '12 Audit St',
        is_active: true,
      },
      {
        id: BRANCH_NORTH,
        name: 'North Branch',
        address: null,
        is_active: true,
      },
    ]),
    findOne: jest.fn().mockResolvedValue({}),
    ...overrides.branches,
  };
  const discovery = {
    listBranchDoctors: jest.fn().mockResolvedValue([
      { id: DOCTOR_OMAR, name: 'Dr. Omar', title: null },
      { id: DOCTOR_SARA, name: 'Dr. Sara', title: null },
    ]),
    listBranchServices: jest.fn().mockResolvedValue([
      { id: 's-1', name: 'Dental cleaning', durationMinutes: 30, price: 150 },
      { id: 's-2', name: 'Consultation', durationMinutes: 30, price: null },
    ]),
    listBranchBookableCatalog: jest.fn().mockResolvedValue([]),
    serviceSelection: jest.fn().mockResolvedValue({
      minutes: 30,
      notOfferedAtBranch: [],
      notOfferedByDoctor: [],
    }),
    ...overrides.discovery,
  };
  const availability = {
    rangeWindows: jest.fn().mockResolvedValue({ slots: [], days: [] }),
  };
  const tenants = {
    findById: jest.fn().mockResolvedValue({ id: TENANT, name: 'Audit Dental Clinic' }),
  };
  const service = new AiToolDispatchService(
    {} as never, // appointments
    availability as never,
    discovery as never,
    {} as never, // dashboardMetrics
    {} as never, // subscriptions
    {} as never, // usage
    {} as never, // customers
    {} as never, // staff
    {} as never, // aiAnalytics
    dataSource as never,
    {} as never, // handovers
    tenants as never,
    {} as never, // paymentLinks
    { patchSelection } as never, // bookingContext
    {} as never, // botActor
    { getCorrelationId: jest.fn().mockReturnValue(null) } as never,
    { get: sessionsGet, patch: sessionsPatch } as never, // sessions
    branches as never,
  );
  return {
    service,
    tenants,
    patchSelection,
    sessionsGet,
    sessionsPatch,
    branches,
    discovery,
    availability,
  };
}

describe('informational tools never write the booking selection', () => {
  it.each([
    ['list_clinic_doctors', AI_TOOL.LIST_CLINIC_DOCTORS, { branchId: BRANCH_MAIN }],
    ['list_clinic_services', AI_TOOL.LIST_CLINIC_SERVICES, { branchId: BRANCH_MAIN }],
    ['list_clinic_branches', AI_TOOL.LIST_CLINIC_BRANCHES, {}],
    [
      'check_availability',
      AI_TOOL.CHECK_AVAILABILITY,
      { branchId: BRANCH_NORTH, staffId: DOCTOR_SARA, serviceIds: ['s-1'], date: '2026-09-22' },
    ],
    ['get_doctor_schedule', AI_TOOL.GET_DOCTOR_SCHEDULE, { branchId: BRANCH_NORTH, staffId: DOCTOR_SARA }],
  ])('%s on WhatsApp leaves the chosen branch and doctor alone', async (_l, tool, args) => {
    const { service, patchSelection, sessionsPatch } = build({
      session: { selectedBranchId: BRANCH_MAIN, selectedDoctorId: DOCTOR_OMAR },
      discovery: {
        doctorSchedule: jest.fn().mockResolvedValue({ weekly: [] }),
      },
    });

    await service.execute(WHATSAPP_CTX, call(tool, args));

    expect(patchSelection).not.toHaveBeenCalled();
    expect(sessionsPatch).not.toHaveBeenCalled();
  });

  it('a clinic with ONE branch: list_clinic_branches still writes nothing (the booking step picks it)', async () => {
    const { service, patchSelection, sessionsPatch } = build({
      session: {},
      branches: {
        findAll: jest.fn().mockResolvedValue([
          { id: BRANCH_MAIN, name: 'Main Branch', address: null, is_active: true },
        ]),
      },
    });

    const res: Record<string, unknown> = await service.execute(
      WHATSAPP_CTX,
      call(AI_TOOL.LIST_CLINIC_BRANCHES),
    );

    expect(res.success).toBe(true);
    expect(patchSelection).not.toHaveBeenCalled();
    expect(sessionsPatch).not.toHaveBeenCalled();
  });

  it('check_availability still refuses on WhatsApp without a service (slot length unknown)', async () => {
    const { service } = build({ session: {} });

    const res = (await service.execute(
      WHATSAPP_CTX,
      call(AI_TOOL.CHECK_AVAILABILITY, {
        branchId: BRANCH_MAIN,
        staffId: DOCTOR_OMAR,
        slotMinutes: 15, // a model-chosen length is never used on WhatsApp
      }),
    )) as never as Record<string, unknown>;

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('SERVICE_REQUIRED');
    expect(res.guidance).toContain('Do not say the doctor is unavailable');
  });
});

describe('describeOwnClinicContext — the pinned WhatsApp booking state', () => {
  const SELECTED = (branchId: string) => ({
    selectedClinicId: TENANT,
    selectedBranchId: branchId,
  });

  it('before any choice it is the date, the step and the branch options — and it writes nothing', async () => {
    const { service, sessionsPatch } = build({ session: {} });

    const block = await service.describeOwnClinicContext(TENANT, CONV);

    expect(block).toMatch(/^WHATSAPP BOOKING STATE/);
    expect(block).toMatch(/- today: \d{4}-\d{2}-\d{2} \(\w+, Asia\/Riyadh\)\./);
    expect(block).toContain('Step 3/10 BRANCH');
    expect(block).toContain(`${BRANCH_MAIN} = Main Branch`);
    expect(block).toContain('chosen: nothing yet');
    expect(sessionsPatch).not.toHaveBeenCalled();
  });

  describe('the date is stated in the clinic’s own timezone', () => {
    const riyadh = { id: BRANCH_MAIN, name: 'Main Branch', address: null, is_active: true, timezone: 'Asia/Riyadh' };
    const la = { id: BRANCH_NORTH, name: 'North Branch', address: null, is_active: true, timezone: 'America/Los_Angeles' };
    // 21:30 UTC on 6 Oct is already 7 Oct in Riyadh (UTC+3) and still 6 Oct in Los Angeles.
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-10-06T21:30:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    });
    afterEach(() => jest.useRealTimers());

    it('uses the SELECTED branch’s zone', async () => {
      const { service } = build({
        session: SELECTED(BRANCH_NORTH),
        branches: { findAll: jest.fn().mockResolvedValue([riyadh, la]) },
      });
      const block = await service.describeOwnClinicContext(TENANT, CONV);
      expect(block).toContain('today: 2026-10-06 (Tuesday, America/Los_Angeles)');
    });

    it('with no branch selected, uses the clinic’s first active branch', async () => {
      const { service } = build({
        session: {},
        branches: { findAll: jest.fn().mockResolvedValue([riyadh, la]) },
      });
      const block = await service.describeOwnClinicContext(TENANT, CONV);
      expect(block).toContain('today: 2026-10-07 (Wednesday, Asia/Riyadh)');
    });

    it('ignores an inactive branch’s zone', async () => {
      const { service } = build({
        session: {},
        branches: { findAll: jest.fn().mockResolvedValue([{ ...riyadh, is_active: false }, la]) },
      });
      const block = await service.describeOwnClinicContext(TENANT, CONV);
      expect(block).toContain('America/Los_Angeles');
    });

    it('falls back to Asia/Riyadh for a clinic with no branches, and for an invalid zone', async () => {
      const none = build({ session: {}, branches: { findAll: jest.fn().mockResolvedValue([]) } });
      expect(await none.service.describeOwnClinicContext(TENANT, CONV)).toContain('2026-10-07 (Wednesday, Asia/Riyadh)');
      const bad = build({
        session: {},
        branches: { findAll: jest.fn().mockResolvedValue([{ ...riyadh, timezone: 'Not/AZone' }]) },
      });
      expect(await bad.service.describeOwnClinicContext(TENANT, CONV)).toContain('2026-10-07 (Wednesday, Asia/Riyadh)');
    });

    it('puts the date right after the header, so the budget (which cuts from the end) keeps it', async () => {
      const { service } = build({ session: SELECTED(BRANCH_MAIN) });
      const lines = (await service.describeOwnClinicContext(TENANT, CONV)).split('\n');
      expect(lines[1]).toMatch(/^- today: /);
    });
  });

  it('reads the branch list and catalog through the tenant it was given — nothing else', async () => {
    const { service, branches, discovery, tenants } = build({ session: SELECTED(BRANCH_MAIN) });

    const block = await service.describeOwnClinicContext(TENANT, CONV);

    expect(branches.findAll).toHaveBeenCalledWith(TENANT);
    // The clinic's name: the same tenant, and only it.
    expect(tenants.findById.mock.calls).toEqual([[TENANT]]);
    expect(block).toContain('- clinic: "Audit Dental Clinic"');
    expect(discovery.listBranchBookableCatalog).toHaveBeenCalledWith(TENANT, BRANCH_MAIN);
  });

  it('a recorded branch this tenant does not have (deleted, deactivated, or another tenant’s) is never pinned', async () => {
    const foreign = '99999999-9999-4999-8999-999999999999';
    const { service, discovery } = build({ session: SELECTED(foreign) });

    const block = await service.describeOwnClinicContext(TENANT, CONV);

    expect(block).not.toContain(foreign);
    expect(block).toContain('Step 3/10 BRANCH');
    expect(discovery.listBranchBookableCatalog).not.toHaveBeenCalled();
  });

  it('a session naming ANOTHER clinic shows a fresh booking, not that clinic’s choices', async () => {
    const { service } = build({
      session: { selectedClinicId: 'tenant-b', selectedBranchId: BRANCH_MAIN },
    });

    const block = await service.describeOwnClinicContext(TENANT, CONV);

    expect(block).toContain('chosen: nothing yet');
    expect(block).toContain('Step 3/10 BRANCH');
  });
});
