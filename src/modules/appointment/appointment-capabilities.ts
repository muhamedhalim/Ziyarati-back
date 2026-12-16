import {
  AppointmentPaymentStatus,
  AppointmentStatus,
} from '../../entities/enums';
import {
  PERMISSION,
  ROLE,
  canViewAppointmentFinancials,
} from '../../rbac/rbac.constants';

/**
 * THE owner of "what may this caller do with this visit's money?", so no
 * screen keeps its own copy of these rules. It is sent on every appointment
 * and queue response as `capabilities`, and the frontend renders from it.
 *
 * These flags only decide what the screen shows. The routes behind each
 * action still enforce permission, visit state and amounts themselves.
 */

/**
 * The statuses a visit can be invoiced in: confirmed (before the consultation
 * begins), in progress, or completed. Invoicing is independent of the
 * consultation lifecycle. `VisitCheckoutService` enforces the same list.
 */
export const INVOICEABLE_STATUSES: readonly AppointmentStatus[] = [
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.COMPLETED,
];

/** Visit statuses for which a payment link is never useful. */
const NO_PAYMENT_LINK_STATUSES: readonly string[] = [
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

/** Payment statuses that still leave something to pay by link. */
const PAYMENT_LINK_PAYMENT_STATUSES: readonly string[] = [
  AppointmentPaymentStatus.UNPAID,
  AppointmentPaymentStatus.DEPOSIT_PAID,
];

export interface AppointmentCapabilities {
  /** The caller may see the visit's money fields (amount, payment status, currency, invoice). */
  canViewFinancials: boolean;
  /** The visit's status allows invoicing, so its payment state is meaningful. */
  billable: boolean;
  /** The caller may issue the invoice and collect payment for this visit now. */
  canCheckout: boolean;
  /** A payment link for this visit is useful and the caller may create one. */
  canCreatePaymentLink: boolean;
}

/** The parts of the signed-in principal the capabilities depend on. */
export interface CapabilityCaller {
  roles: readonly string[];
  permissions: readonly string[];
}

/** The parts of a visit the capabilities depend on. */
export interface CapabilityVisit {
  status: string;
  paymentStatus: string | null | undefined;
  totalAmount: number | string | null | undefined;
}

/** Same rule as `PermissionsGuard`: the platform super-admin holds every permission. */
function holds(caller: CapabilityCaller, permission: string): boolean {
  return (
    caller.roles.includes(ROLE.SUPER_ADMIN) ||
    caller.permissions.includes(permission)
  );
}

export function isInvoiceableStatus(status: string): boolean {
  return (INVOICEABLE_STATUSES as readonly string[]).includes(status);
}

export function appointmentCapabilities(
  visit: CapabilityVisit,
  caller: CapabilityCaller,
): AppointmentCapabilities {
  const canViewFinancials = canViewAppointmentFinancials(caller.permissions);
  const billable = isInvoiceableStatus(visit.status);
  const total = Number(visit.totalAmount ?? 0);
  return {
    canViewFinancials,
    billable,
    canCheckout:
      canViewFinancials &&
      billable &&
      holds(caller, PERMISSION.APPOINTMENTS_PAYMENT_COLLECT),
    canCreatePaymentLink:
      canViewFinancials &&
      holds(caller, PERMISSION.PAYMENTS_MANAGE) &&
      total > 0 &&
      !NO_PAYMENT_LINK_STATUSES.includes(visit.status) &&
      PAYMENT_LINK_PAYMENT_STATUSES.includes(visit.paymentStatus ?? ''),
  };
}
