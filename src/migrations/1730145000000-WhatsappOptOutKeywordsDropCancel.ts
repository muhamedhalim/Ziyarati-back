import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `whatsapp.opt_out_keywords` — remove "cancel" and "إلغاء" from a STORED value.
 *
 * The registry default no longer lists them: patients send those exact words to
 * cancel an APPOINTMENT, and because opt-out matches the whole message, a bare
 * "Cancel" opted the patient out of every WhatsApp (and email) message with no
 * reply. But a `system_settings` row, once saved, overrides the registry default,
 * so a platform where an admin ever pressed Save still has the old words. This
 * deals with that stored value.
 *
 * Only those two tokens go. Any other keyword the admin added or removed is kept,
 * in its original spelling and order. If nothing else is left the row is deleted,
 * which restores the (new) registry default. A missing row, or a value that is not
 * a string, is left untouched — the runtime already falls back to the default.
 *
 * Idempotent (a second run finds nothing to remove). No schema change, nothing
 * else is deleted. `down()` does not restore the words: re-adding a known
 * accidental-opt-out trigger would be the wrong direction to roll back to.
 */
const KEY = 'whatsapp.opt_out_keywords';
const REMOVED = new Set(['cancel', 'إلغاء']);
const SEPARATOR = /[,،\r\n]+/;

export class WhatsappOptOutKeywordsDropCancel1730145000000
  implements MigrationInterface
{
  public async up(q: QueryRunner): Promise<void> {
    const rows: Array<{ id: string; value: unknown }> = await q.query(
      `SELECT "id", "value" FROM "system_settings" WHERE "key" = $1`,
      [KEY],
    );

    for (const row of rows ?? []) {
      if (typeof row.value !== 'string') continue;

      const tokens = row.value.split(SEPARATOR);
      const kept = tokens.filter(
        (t) => t.trim() && !REMOVED.has(t.trim().toLowerCase()),
      );
      const removedAny = tokens.some((t) => REMOVED.has(t.trim().toLowerCase()));
      if (!removedAny) continue;

      if (kept.length === 0) {
        await q.query(`DELETE FROM "system_settings" WHERE "id" = $1`, [row.id]);
      } else {
        await q.query(
          `UPDATE "system_settings" SET "value" = $1::jsonb, "updated_at" = now() WHERE "id" = $2`,
          [JSON.stringify(kept.map((t) => t.trim()).join(',')), row.id],
        );
      }
    }
  }

  public async down(): Promise<void> {
    // Deliberately empty — see the class docstring.
  }
}
