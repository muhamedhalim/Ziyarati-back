import { AppointmentChangeToolHandler } from './ai-tool-appointment-change.handler';
import { PERMISSION } from '../../../rbac/rbac.constants';

/**
 * AI reschedule: a zone-less `newStartAt` the model wrote ("2026-12-01T10:00")
 * is the CLINIC's wall clock (Asia/Riyadh by default), never UTC. The instant
 * the confirmation gate pins must be the instant `AppointmentsService.reschedule`
 * will book, otherwise the patient confirms 10:00 and gets 13:00.
 */
const APPOINTMENT_ID = '11111111-1111-4111-8111-111111111111';

function build(appointment: Record<string, unknown>) {
  const reschedule = jest.fn().mockResolvedValue({
    id: APPOINTMENT_ID,
    start_at: new Date('2026-12-01T07:00:00.000Z'),
    end_at: new Date('2026-12-01T07:30:00.000Z'),
  });
  const handler = new AppointmentChangeToolHandler({
    appointments: { reschedule },
  } as never) as any;
  handler.assertOwnAppointment = jest.fn().mockResolvedValue({ appointment });
  handler.findByKey = jest.fn().mockResolvedValue(null);
  handler.changePolicyRefusal = jest.fn().mockResolvedValue(null);
  handler.describeAppointment = jest.fn().mockResolvedValue({});
  handler.confirmationGate = jest.fn().mockResolvedValue(null);
  handler.run = jest.fn(
    async (_ctx: unknown, _tool: string, _key: string, _args: unknown, exec: () => Promise<{ toolResult: unknown }>) =>
      (await exec()).toolResult,
  );
  return { handler, reschedule };
}

const ctx = {
  tenantId: 'tenant-1',
  actorUserId: 'user-1',
  customerId: 'cust-1',
  permissions: [PERMISSION.APPOINTMENTS_RESCHEDULE],
} as never;

const pinnedKey = (handler: any): string => handler.confirmationGate.mock.calls[0][3];

describe('AI reschedule — zone-less time is the clinic wall clock', () => {
  it('reads 10:00 as 10:00 Riyadh (07:00Z) for a Riyadh branch', async () => {
    const { handler } = build({ branch: { timezone: 'Asia/Riyadh' }, booked_timezone: null });
    await handler.rescheduleAppointment(ctx, {
      appointmentId: APPOINTMENT_ID,
      newStartAt: '2026-12-01T10:00',
    });
    expect(pinnedKey(handler)).toBe(`reschedule:${APPOINTMENT_ID}:2026-12-01T07:00:00.000Z`);
  });

  it('defaults to Riyadh when neither the branch nor the booked snapshot has a zone (legacy rows)', async () => {
    const { handler } = build({ branch: { timezone: null }, booked_timezone: null });
    await handler.rescheduleAppointment(ctx, {
      appointmentId: APPOINTMENT_ID,
      newStartAt: '2026-12-01T10:00:00',
    });
    expect(pinnedKey(handler)).toBe(`reschedule:${APPOINTMENT_ID}:2026-12-01T07:00:00.000Z`);
  });

  it("uses the branch's own zone when it is not Riyadh", async () => {
    const { handler } = build({ branch: { timezone: 'Africa/Cairo' }, booked_timezone: null });
    await handler.rescheduleAppointment(ctx, {
      appointmentId: APPOINTMENT_ID,
      newStartAt: '2026-12-01T10:00',
    });
    // Cairo is UTC+2 in December.
    expect(pinnedKey(handler)).toBe(`reschedule:${APPOINTMENT_ID}:2026-12-01T08:00:00.000Z`);
  });

  it('leaves an explicit Z / offset untouched, and two spellings of one instant pin one key', async () => {
    const a = build({ branch: { timezone: 'Asia/Riyadh' } });
    const b = build({ branch: { timezone: 'Asia/Riyadh' } });
    await a.handler.rescheduleAppointment(ctx, { appointmentId: APPOINTMENT_ID, newStartAt: '2026-12-01T07:00:00Z' });
    await b.handler.rescheduleAppointment(ctx, { appointmentId: APPOINTMENT_ID, newStartAt: '2026-12-01T10:00:00+03:00' });
    expect(pinnedKey(a.handler)).toBe(pinnedKey(b.handler));
    expect(pinnedKey(a.handler)).toBe(`reschedule:${APPOINTMENT_ID}:2026-12-01T07:00:00.000Z`);
  });

  it('hands the ORIGINAL string to AppointmentsService.reschedule (which applies the same branch-zone rule)', async () => {
    const { handler, reschedule } = build({ branch: { timezone: 'Asia/Riyadh' } });
    await handler.rescheduleAppointment(ctx, {
      appointmentId: APPOINTMENT_ID,
      newStartAt: '2026-12-01T10:00',
    });
    expect(reschedule).toHaveBeenCalledWith(
      'tenant-1',
      'user-1',
      APPOINTMENT_ID,
      expect.objectContaining({ newStartAt: '2026-12-01T10:00' }),
      expect.anything(),
    );
  });

  it('rejects a time that is not an ISO timestamp', async () => {
    const { handler } = build({ branch: { timezone: 'Asia/Riyadh' } });
    const res = await handler.rescheduleAppointment(ctx, {
      appointmentId: APPOINTMENT_ID,
      newStartAt: 'tomorrow at ten',
    });
    expect(res).toMatchObject({ success: false });
  });
});
