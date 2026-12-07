import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ReviewRequestListener } from './review-request.listener';
import { NotificationSchedulerService } from './notification-scheduler.service';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';
import { AppointmentCompletedEvent } from '../../events/appointment.events';
import {
  NOTIFICATION_CHANNEL,
  RECIPIENT_TYPE,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from './notification.constants';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const APPT = 'a1';
const CUSTOMER = 'c1';
const COMPLETED_AT = new Date('2026-07-01T12:00:00.000Z');

describe('ReviewRequestListener.onAppointmentCompleted', () => {
  let listener: ReviewRequestListener;
  let settings: MockRepository;
  let templates: MockRepository;
  let scheduler: { schedule: jest.Mock };

  const TEMPLATE = { id: 'tmpl-rr' };

  beforeEach(async () => {
    settings = createMockRepository();
    templates = createMockRepository();
    templates.findOne.mockResolvedValue(TEMPLATE);
    scheduler = { schedule: jest.fn().mockResolvedValue({ id: 'sched-1' }) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewRequestListener,
        { provide: getRepositoryToken(TenantSetting), useValue: settings },
        {
          provide: getRepositoryToken(NotificationTemplate),
          useValue: templates,
        },
        { provide: NotificationSchedulerService, useValue: scheduler },
      ],
    }).compile();
    listener = moduleRef.get(ReviewRequestListener);
  });

  afterEach(() => jest.clearAllMocks());

  const event = (completedAt: Date | undefined = COMPLETED_AT) =>
    new AppointmentCompletedEvent(TENANT, APPT, CUSTOMER, completedAt);

  it('schedules nothing when no delay is configured', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [],
    });
    await listener.onAppointmentCompleted(event());
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('schedules nothing when the settings row itself is missing', async () => {
    settings.findOne.mockResolvedValueOnce(null);
    await listener.onAppointmentCompleted(event());
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('schedules nothing when no active review_request WhatsApp template exists for the tenant', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [30],
    });
    templates.findOne.mockResolvedValueOnce(null);
    await listener.onAppointmentCompleted(event());
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('looks up the template by tenant + review_request type + WHATSAPP + active', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [30],
    });
    await listener.onAppointmentCompleted(event());
    expect(templates.findOne).toHaveBeenCalledWith({
      where: {
        tenant: { id: TENANT },
        type: REVIEW_REQUEST_TEMPLATE_TYPE,
        channel: NOTIFICATION_CHANNEL.WHATSAPP,
        is_active: true,
      },
    });
  });

  it('schedules exactly ONE job when only one delay is selected, anchored to completedAt + that delay', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [30],
    });
    await listener.onAppointmentCompleted(event());

    expect(scheduler.schedule).toHaveBeenCalledTimes(1);
    const [tenantId, dto, sourceRef] = scheduler.schedule.mock.calls[0];
    expect(tenantId).toBe(TENANT);
    expect(dto).toMatchObject({
      templateId: TEMPLATE.id,
      appointmentId: APPT,
      recipientType: RECIPIENT_TYPE.CUSTOMER,
      recipientId: CUSTOMER,
    });
    expect(dto.scheduledAt).toBe(
      new Date(COMPLETED_AT.getTime() + 30 * 60_000).toISOString(),
    );
    expect(sourceRef).toBe(`review-request:${APPT}:30`);
  });

  it('schedules TWO independent jobs when 30 AND 120 are both selected, each with its own sourceRef', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [30, 120],
    });
    await listener.onAppointmentCompleted(event());

    expect(scheduler.schedule).toHaveBeenCalledTimes(2);
    const sourceRefs = scheduler.schedule.mock.calls.map((c) => c[2]);
    expect(sourceRefs).toEqual([
      `review-request:${APPT}:30`,
      `review-request:${APPT}:120`,
    ]);
  });

  it('anchors the delay to completedAt, NOT to "now" — a late-processed event still schedules relative to the real end of the consultation', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [60],
    });
    const longAgo = new Date('2020-01-01T00:00:00.000Z');
    await listener.onAppointmentCompleted(event(longAgo));

    const [, dto] = scheduler.schedule.mock.calls[0];
    expect(dto.scheduledAt).toBe(
      new Date(longAgo.getTime() + 60 * 60_000).toISOString(),
    );
  });

  it('one delay failing to schedule does not suppress the others', async () => {
    settings.findOne.mockResolvedValueOnce({
      id: 'ts1',
      review_request_delay_minutes: [30, 60],
    });
    scheduler.schedule
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ id: 'sched-2' });

    await expect(
      listener.onAppointmentCompleted(event()),
    ).resolves.toBeUndefined();
    expect(scheduler.schedule).toHaveBeenCalledTimes(2);
  });

  // WhatsApp journey audit, gap 6 — visit end is a manual click, so a visit
  // forgotten and closed days later must not ask "how was your visit?" then.
  describe('a visit closed long after it was booked to end', () => {
    const closed = (hoursAfterEnd: number) =>
      new AppointmentCompletedEvent(
        TENANT,
        APPT,
        CUSTOMER,
        COMPLETED_AT,
        new Date(COMPLETED_AT.getTime() - hoursAfterEnd * 60 * 60_000),
      );
    beforeEach(() =>
      settings.findOne.mockResolvedValue({ id: 'ts1', review_request_delay_minutes: [60] }),
    );

    it('closed later the same day (end-of-day wrap-up) still gets the request, anchored to the close', async () => {
      await listener.onAppointmentCompleted(closed(8));
      expect(scheduler.schedule).toHaveBeenCalledTimes(1);
      expect(scheduler.schedule.mock.calls[0][1].scheduledAt).toBe(
        new Date(COMPLETED_AT.getTime() + 60 * 60_000).toISOString(),
      );
    });

    it('closed more than 24 hours after its booked end gets none', async () => {
      await listener.onAppointmentCompleted(closed(25));
      expect(scheduler.schedule).not.toHaveBeenCalled();
    });

    it('closed early (the visit ran short) is unaffected', async () => {
      await listener.onAppointmentCompleted(closed(-0.5));
      expect(scheduler.schedule).toHaveBeenCalledTimes(1);
    });
  });
});
