import { PatientQueueService } from './patient-queue.service';
import { AppointmentStatus, QueueState } from '../../entities/enums';
import { QUEUE_EVENT, QueueEntryChangedEvent } from '../../events/queue.events';

/**
 * Check-in and call change no appointment status, so they emit no
 * `appointment.*` event. They now emit `queue.entry_changed` so the Patient
 * Journey cache (JourneyCacheListener) drops its aggregate and the new arrival
 * shows on the next read instead of after the cache TTL.
 */
describe('PatientQueueService — queue.entry_changed', () => {
  const TENANT = 't1';
  const USER = 'u1';

  function build(withEmitter = true) {
    const entries = {
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: object) => ({ ...v, id: 'e-new' })),
    };
    const appointments = {
      findOne: jest.fn().mockResolvedValue({
        id: 'a1',
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1', timezone: 'Asia/Riyadh' },
        customer: { id: 'c1' },
        staff: { id: 's1', user: { full_name: 'Dr' } },
      }),
    };
    const events = { emit: jest.fn() };
    const service = new PatientQueueService(
      entries as never,
      appointments as never,
      {} as never,
      { changeStatus: jest.fn() } as never,
      { record: jest.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      {
        assertMayDriveAppointment: jest.fn().mockResolvedValue(false),
      } as never,
      withEmitter ? (events as never) : undefined,
    );
    jest
      .spyOn(service as never, 'resolveOwnBranchIds' as never)
      .mockResolvedValue([] as never);
    // No NOT_ARRIVED row to convert: a fresh check-in inserts one entry.
    jest
      .spyOn(service as never, 'convertNotArrived' as never)
      .mockResolvedValue(null as never);
    jest
      .spyOn(service as never, 'reload' as never)
      .mockResolvedValue({ id: 'e1' } as never);
    return { service, events, entries };
  }

  it('a check-in emits one CHECKED_IN event for the appointment, after the row is written', async () => {
    const { service, events, entries } = build();
    await service.checkIn(TENANT, USER, { appointmentId: 'a1' } as never);

    expect(entries.save).toHaveBeenCalledTimes(1);
    expect(entries.save.mock.calls[0][0]).toMatchObject({
      state: QueueState.WAITING,
    });
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(
      QUEUE_EVENT.ENTRY_CHANGED,
      new QueueEntryChangedEvent(TENANT, 'a1', 'CHECKED_IN'),
    );
  });

  it('a failed check-in emits nothing', async () => {
    const { service, events, entries } = build();
    entries.save.mockRejectedValueOnce(new Error('db down'));
    await expect(
      service.checkIn(TENANT, USER, { appointmentId: 'a1' } as never),
    ).rejects.toThrow('db down');
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a call emits CALLED only after the WAITING → CALLED claim succeeded', async () => {
    const { service, events } = build();
    jest
      .spyOn(service as never, 'assertEntryBranchAccess' as never)
      .mockResolvedValue({ id: 'e1', appointment: { id: 'a1' } } as never);
    const claim = jest
      .spyOn(service as never, 'claim' as never)
      .mockRejectedValueOnce(new Error('409') as never);

    await expect(service.call(TENANT, USER, 'e1')).rejects.toThrow('409');
    expect(events.emit).not.toHaveBeenCalled();

    claim.mockResolvedValueOnce(undefined as never);
    await service.call(TENANT, USER, 'e1');
    expect(events.emit).toHaveBeenCalledWith(
      QUEUE_EVENT.ENTRY_CHANGED,
      new QueueEntryChangedEvent(TENANT, 'a1', 'CALLED'),
    );
  });

  it('works without an emitter (hand-built instances)', async () => {
    const { service } = build(false);
    await expect(
      service.checkIn(TENANT, USER, { appointmentId: 'a1' } as never),
    ).resolves.toEqual({ id: 'e1' });
  });
});
