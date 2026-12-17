import { EntityManager } from 'typeorm';

import { QueueState } from '../../entities/enums';

/**
 * Closes the LIVE queue entry of a visit that has just been COMPLETED, inside
 * the caller's transaction. Called by `AppointmentsService` whenever an
 * appointment becomes COMPLETED — whichever door it came through (the queue's
 * Complete, the appointments page, the visit checkout) — so a completed visit
 * can never keep a live row on the board, and a failed completion can never
 * leave the entry closed.
 *
 * Idempotent: a visit with no live entry (or one already closed) matches
 * nothing. A patient who never "arrived" (a `NOT_ARRIVED` row, skipped before
 * arrival) but whose visit is completed anyway (the reception ended the session
 * directly) gets their arrival stamped to the completion instant: a COMPLETED
 * row always has one (`CHK_queue_entries_arrived_at`).
 */
export async function closeLiveQueueEntry(
  manager: EntityManager,
  tenantId: string,
  appointmentId: string,
): Promise<number> {
  const rows: unknown = await manager.query(
    `UPDATE "queue_entries"
        SET "state" = '${QueueState.COMPLETED}',
            "arrived_at" = COALESCE("arrived_at", now()),
            "ended_at" = now(),
            "updated_at" = now()
      WHERE "tenantId" = $1 AND "appointmentId" = $2
        AND "state" IN ('${QueueState.NOT_ARRIVED}', '${QueueState.WAITING}', '${QueueState.CALLED}',
                        '${QueueState.IN_CONSULTATION}', '${QueueState.SKIPPED}')
      RETURNING "id"`,
    [tenantId, appointmentId],
  );
  // `UPDATE … RETURNING` through `query()` answers a `[rows, count]` tuple.
  const list = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows;
  return Array.isArray(list) ? list.length : 0;
}

/**
 * Marks the visit's LIVE, checked-in queue entry as in consultation when the
 * appointment becomes IN_PROGRESS through any door other than the queue's own
 * Start (the appointment page, the visit popup), inside the caller's
 * transaction. "Start consultation" is what ends the patient's wait, wherever
 * it is clicked: without this the entry stayed WAITING, the board's waiting
 * counter kept running while the patient was with the doctor, and the Patient
 * Journey had no check-in-to-start interval for the visit.
 *
 * Idempotent and never a second stamp: the queue's own Start claims the entry
 * (WAITING/CALLED → IN_CONSULTATION, `started_at` set) BEFORE it changes the
 * appointment, so this matches nothing then; an entry already started keeps
 * its original `started_at`. A patient who never checked in (`NOT_ARRIVED`,
 * no arrival) has no wait to end and is left alone.
 */
export async function startLiveQueueEntry(
  manager: EntityManager,
  tenantId: string,
  appointmentId: string,
): Promise<number> {
  const rows: unknown = await manager.query(
    `UPDATE "queue_entries"
        SET "state" = '${QueueState.IN_CONSULTATION}',
            "started_at" = COALESCE("started_at", now()),
            "updated_at" = now()
      WHERE "tenantId" = $1 AND "appointmentId" = $2
        AND "arrived_at" IS NOT NULL
        AND "state" IN ('${QueueState.WAITING}', '${QueueState.CALLED}', '${QueueState.SKIPPED}')
      RETURNING "id"`,
    [tenantId, appointmentId],
  );
  const list = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows;
  return Array.isArray(list) ? list.length : 0;
}
