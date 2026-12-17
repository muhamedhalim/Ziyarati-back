/**
 * Queue transitions that have NO appointment-side status change, and so emit
 * no `appointment.*` event: a check-in (arrival) and a call. Start, complete
 * and no-show already go through `AppointmentsService.changeStatus` and emit
 * their appointment event. Post-commit, fire-and-forget: a listener must never
 * affect the queue action that triggered it.
 */
export const QUEUE_EVENT = {
  ENTRY_CHANGED: 'queue.entry_changed',
} as const;

export class QueueEntryChangedEvent {
  static readonly eventName = QUEUE_EVENT.ENTRY_CHANGED;
  constructor(
    readonly tenantId: string,
    readonly appointmentId: string,
    readonly action: 'CHECKED_IN' | 'CALLED',
  ) {}
}
