import { readFileSync } from 'fs';
import { join } from 'path';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentStatus } from '../../entities/enums';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';
import {
  INVOICEABLE_STATUSES,
  appointmentCapabilities,
} from './appointment-capabilities';
import {
  presentAppointment,
  presentAppointmentList,
} from './appointment-financial-redaction';
import {
  presentQueueDay,
  presentQueueEntry,
} from '../patient-queue/patient-queue-financial-redaction';
import type {
  QueueDayResult,
  QueueEntryView,
} from '../patient-queue/patient-queue.service';

const receptionist = {
  roles: ['receptionist'],
  permissions: [
    PERMISSION.APPOINTMENTS_READ,
    PERMISSION.APPOINTMENTS_CREATE,
    PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
    PERMISSION.PAYMENTS_MANAGE,
  ],
};
const doctor = {
  roles: ['doctor'],
  permissions: [PERMISSION.APPOINTMENTS_READ_OWN],
};
const nurse = { roles: ['nurse'], permissions: [PERMISSION.APPOINTMENTS_READ] };

const visit = (
  status: string,
  paymentStatus = 'UNPAID',
  totalAmount: number | null = 150,
) => ({ status, paymentStatus, totalAmount });

describe('appointmentCapabilities', () => {
  it.each(Object.values(AppointmentStatus))(
    'billable/checkout for status %s follow the invoiceable list',
    (status) => {
      const caps = appointmentCapabilities(visit(status), receptionist);
      const invoiceable = INVOICEABLE_STATUSES.includes(status);
      expect(caps.billable).toBe(invoiceable);
      expect(caps.canCheckout).toBe(invoiceable);
    },
  );

  it('a caller without appointments.payment.collect sees the state but cannot check out', () => {
    const caps = appointmentCapabilities(visit('CONFIRMED'), doctor);
    expect(caps).toEqual({
      canViewFinancials: true,
      billable: true,
      canCheckout: false,
      canCreatePaymentLink: false,
    });
  });

  it('a caller who may not see money gets no money capability at all', () => {
    expect(appointmentCapabilities(visit('CONFIRMED'), nurse)).toEqual({
      canViewFinancials: false,
      billable: true,
      canCheckout: false,
      canCreatePaymentLink: false,
    });
  });

  it('the platform super-admin holds every permission, as in PermissionsGuard', () => {
    const caps = appointmentCapabilities(visit('COMPLETED'), {
      roles: [ROLE.SUPER_ADMIN],
      permissions: [PERMISSION.PAYMENTS_READ],
    });
    expect(caps.canCheckout).toBe(true);
    expect(caps.canCreatePaymentLink).toBe(true);
  });

  it.each([
    ['CONFIRMED', 'UNPAID', 150, true],
    ['PENDING_PAYMENT', 'DEPOSIT_PAID', '80.50', true],
    ['CONFIRMED', 'PAID', 150, false],
    ['CONFIRMED', 'INSURANCE', 150, false],
    ['CANCELLED', 'UNPAID', 150, false],
    ['NO_SHOW', 'UNPAID', 150, false],
    ['CONFIRMED', 'UNPAID', 0, false],
    ['CONFIRMED', 'UNPAID', null, false],
  ] as const)(
    'payment link for status %s / payment %s / total %s → %s',
    (status, paymentStatus, total, expected) => {
      const caps = appointmentCapabilities(
        { status, paymentStatus, totalAmount: total },
        receptionist,
      );
      expect(caps.canCreatePaymentLink).toBe(expected);
    },
  );

  it('VisitCheckoutService enforces the same invoiceable list (no private copy)', () => {
    const src = readFileSync(
      join(__dirname, 'visit-checkout.service.ts'),
      'utf8',
    );
    expect(src).toContain('const INVOICEABLE = INVOICEABLE_STATUSES;');
    expect(src).not.toMatch(/INVOICEABLE[^=\n]*=\s*\[/);
  });
});

describe('presentAppointment', () => {
  const appointment = () =>
    ({
      id: 'a1',
      status: 'CONFIRMED',
      payment_status: 'UNPAID',
      total_amount: 150,
      currency: 'SAR',
      services: [],
    }) as unknown as Appointment;

  it('computes capabilities from the full row, then redacts for a caller who may not see money', () => {
    const out = presentAppointment(appointment(), nurse);
    expect(out.capabilities.canViewFinancials).toBe(false);
    expect(out.capabilities.billable).toBe(true);
    expect(out).not.toHaveProperty('total_amount');
    expect(out).not.toHaveProperty('payment_status');
  });

  it('keeps the money fields and offers the actions to a receptionist', () => {
    const [out] = presentAppointmentList([appointment()], receptionist);
    expect(out.total_amount).toBe(150);
    expect(out.capabilities).toEqual({
      canViewFinancials: true,
      billable: true,
      canCheckout: true,
      canCreatePaymentLink: true,
    });
  });
});

describe('queue presenters', () => {
  it('a queue entry carries no amount, so it never offers a payment link', () => {
    const view = {
      appointment: {
        id: 'a1',
        startAt: new Date(),
        status: 'IN_PROGRESS',
        paymentStatus: 'UNPAID',
      },
    } as unknown as QueueEntryView;
    const out = presentQueueEntry(view, receptionist);
    expect(out.capabilities).toEqual({
      canViewFinancials: true,
      billable: true,
      canCheckout: true,
    });
  });

  it('day rows get capabilities before the invoice and amounts are withheld', () => {
    const day = {
      data: [
        {
          appointment: {
            id: 'a1',
            status: 'COMPLETED',
            paymentStatus: 'UNPAID',
            totalAmount: 90,
            currency: 'SAR',
          },
          invoice: null,
        },
      ],
    } as unknown as QueueDayResult;
    const out = presentQueueDay(day, nurse);
    expect(out.data[0].capabilities?.canViewFinancials).toBe(false);
    expect(out.data[0].capabilities?.canCheckout).toBe(false);
    expect(out.data[0]).not.toHaveProperty('invoice');
    expect(out.data[0].appointment).not.toHaveProperty('totalAmount');
  });
});
