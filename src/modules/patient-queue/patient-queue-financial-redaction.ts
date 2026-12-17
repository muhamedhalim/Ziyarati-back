import {
  CapabilityCaller,
  appointmentCapabilities,
} from '../appointment/appointment-capabilities';
import {
  PERMISSION,
  canViewAppointmentFinancials,
} from '../../rbac/rbac.constants';
import {
  QueueDayResult,
  QueueEntryView,
  QueueListResult,
} from './patient-queue.service';

/**
 * Nurse role — response-boundary financial redaction, the queue's own
 * counterpart to `appointment-financial-redaction.ts`. `QueueEntryView`
 * carries exactly one financial field: `appointment.paymentStatus`.
 * `canViewAppointmentFinancials` (rbac.constants.ts) decides who; `delete`d
 * rather than nulled for the same reason as the appointment module — an
 * absent field reads as "withheld", a `null` could read as "unpaid".
 */
export function redactQueueEntryFinancials(
  view: QueueEntryView,
  canView: boolean,
): QueueEntryView {
  if (canView) return view;
  delete (view.appointment as unknown as Record<string, unknown>).paymentStatus;
  return view;
}

export function redactQueueListFinancials(
  result: QueueListResult,
  canView: boolean,
): QueueListResult {
  if (canView) return result;
  for (const entry of result.data) redactQueueEntryFinancials(entry, canView);
  return result;
}

export function redactQueueDayFinancials(
  result: QueueDayResult,
  canView: boolean,
): QueueDayResult {
  if (canView) return result;
  for (const row of result.data) {
    const appointment = row.appointment as unknown as Record<string, unknown>;
    delete appointment.paymentStatus;
    delete appointment.totalAmount;
    delete appointment.currency;
    // The invoice is money: withheld (absent), never an empty object.
    delete (row as unknown as Record<string, unknown>).invoice;
  }
  return result;
}

/**
 * The response boundary for queue views: attaches the caller's `capabilities`
 * for each visit (computed BEFORE redaction, from the full view), then
 * withholds the money fields from a caller who may not see them.
 */
export function presentQueueEntry(
  view: QueueEntryView,
  caller: CapabilityCaller,
): QueueEntryView {
  // A queue entry carries no amount, so it never offers a payment link.
  const { canCreatePaymentLink: _link, ...capabilities } =
    appointmentCapabilities(
      {
        status: view.appointment.status,
        paymentStatus: view.appointment.paymentStatus,
        totalAmount: null,
      },
      caller,
    );
  view.capabilities = capabilities;
  return redactQueueEntryFinancials(
    view,
    canViewAppointmentFinancials(caller.permissions),
  );
}

export function presentQueueList(
  result: QueueListResult,
  caller: CapabilityCaller,
): QueueListResult {
  for (const entry of result.data) presentQueueEntry(entry, caller);
  return result;
}

export function presentQueueDay(
  result: QueueDayResult,
  caller: CapabilityCaller,
): QueueDayResult {
  // The ID number is CRM data: queue access alone does not grant it.
  const canReadCustomers = caller.permissions?.includes(
    PERMISSION.CRM_CUSTOMERS_READ,
  );
  for (const row of result.data) {
    if (!canReadCustomers) delete row.customer?.nationalId;
    row.capabilities = appointmentCapabilities(
      {
        status: row.appointment.status,
        paymentStatus: row.appointment.paymentStatus,
        totalAmount: row.appointment.totalAmount,
      },
      caller,
    );
  }
  return redactQueueDayFinancials(
    result,
    canViewAppointmentFinancials(caller.permissions),
  );
}
