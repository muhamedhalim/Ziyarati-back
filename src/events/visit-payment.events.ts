/**
 * A completed visit's consultation fee was confirmed collected at the clinic
 * counter ("Mark as paid"). Emitted AFTER the payment transaction commits, only
 * when a NEW payment row was written (an idempotent repeat emits nothing), so a
 * listener can drop cached sales figures without ever seeing the same sale twice.
 *
 * Kept apart from `APPOINTMENT_EVENT`: this is a payment fact, not a scheduling
 * transition, and nothing that reacts to scheduling transitions should wake up.
 */
export const VISIT_PAYMENT_EVENT = {
  COLLECTED: 'visit.payment_collected',
} as const;

export class VisitPaymentCollectedEvent {
  static readonly eventName = VISIT_PAYMENT_EVENT.COLLECTED;
  constructor(
    readonly tenantId: string,
    readonly appointmentId: string,
    readonly paymentId: string,
  ) {}
}
