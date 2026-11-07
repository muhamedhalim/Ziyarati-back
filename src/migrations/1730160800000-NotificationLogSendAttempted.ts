import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IDM-06/07 - durable "a provider call was started" marker on the claimed
 * WhatsApp log row (`notification_logs`), taken just before the Meta request.
 * A stale SENDING row that carries it is an UNKNOWN outcome (parked
 * SEND_UNCERTAIN), never silently re-sent; one without it never reached Meta and
 * is safe to reclaim.
 *
 * Additive, defaulted, idempotent. Existing rows: false.
 */
export class NotificationLogSendAttempted1730160800000
  implements MigrationInterface
{
  name = 'NotificationLogSendAttempted1730160800000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "notification_logs" ADD COLUMN IF NOT EXISTS "send_attempted" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "notification_logs" DROP COLUMN IF EXISTS "send_attempted"`,
    );
  }
}
