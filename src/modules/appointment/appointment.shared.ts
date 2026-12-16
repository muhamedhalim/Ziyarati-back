/**
 * Types, rules and constants shared by `AppointmentsService` and its units
 * (audit P-03 split).
 */

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { type ReminderView } from '../notifications/appointment-reminder-view';

import { Service } from '../../entities/Services/Service';

import { AppointmentStatus } from '../../entities/enums';

/** Authenticated principal's identity + permission set — enough to apply ownership scoping. */
export interface AppointmentCaller {
  id: string;
  permissions: string[];
}

/** Terminal statuses — no further lifecycle transitions are permitted. */
export const TERMINAL_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

/**
 * Allowed status transitions (the appointment lifecycle state-machine).
 * `RESCHEDULED` is reachable only through the reschedule flow, not changeStatus.
 */
export const ALLOWED_TRANSITIONS: Record<
  AppointmentStatus,
  AppointmentStatus[]
> = {
  [AppointmentStatus.PENDING_PAYMENT]: [
    AppointmentStatus.CONFIRMED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.CONFIRMED]: [
    AppointmentStatus.IN_PROGRESS,
    AppointmentStatus.COMPLETED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.IN_PROGRESS]: [
    AppointmentStatus.COMPLETED,
    AppointmentStatus.CANCELLED,
  ],
  [AppointmentStatus.RESCHEDULED]: [
    AppointmentStatus.CONFIRMED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.COMPLETED]: [],
  [AppointmentStatus.CANCELLED]: [],
  [AppointmentStatus.NO_SHOW]: [],
};

/**
 * A service together with the price that applies AT the appointment's branch —
 * from `service_prices` when the clinic has configured one there, else the
 * service's own `base_price`. Carried through window/total computation and
 * snapshotted onto `appointment_services`, so the charged amount is always
 * server-derived.
 */
export interface PricedService {
  service: Service;
  /** EFFECTIVE price at booking time (offer price while one is active). */
  price: number;
  /** ORIGINAL price (branch price, else base) — snapshotted beside `price`. */
  originalPrice: number;
}

/** A single chronological entry in the unified appointment timeline. */
export interface TimelineEntry {
  type:
    | 'created'
    | 'status_log'
    | 'history'
    | 'note'
    | 'reschedule'
    | 'cancellation';
  at: Date;
  data: Record<string, unknown>;
}

export type { ReminderView };

/** Attempts (first run + retries) for a window-writing transaction that loses a deadlock. */
export const WINDOW_WRITE_MAX_ATTEMPTS = 4;

/**
 * The non-sensitive human label an appointment carries into the Activity log:
 * the booked service name(s), never the patient. Returns undefined when the
 * services relation was not loaded, which is correct — a missing label is far
 * better than a wrong or sensitive one.
 */
export function appointmentLabel(appointment: Appointment): string | null {
  const names = (appointment.services ?? [])
    .map((row) => row.service?.name)
    .filter((name): name is string => !!name);
  return names.length > 0 ? names.join(', ') : null;
}
