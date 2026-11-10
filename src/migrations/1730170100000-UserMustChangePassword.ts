import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * T-202 (audit F-16): a temporary credential must be replaced before the account can use
 * anything. `users.must_change_password` is set when staff are created with an emailed/shown
 * temporary password, and cleared by a password change or reset.
 *
 * Backfill: every staff account that has NEVER signed in still holds the temporary password it
 * was given, so it is flagged. Staff who already signed in with a temporary password cannot be
 * told apart from those who later chose their own (no password-changed timestamp exists), so
 * they are not flagged. Additive and idempotent.
 */
export class UserMustChangePassword1730170100000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "must_change_password" boolean NOT NULL DEFAULT false`,
    );
    await q.query(`
      UPDATE "users" u
         SET "must_change_password" = true
       WHERE u."last_login_at" IS NULL
         AND u."must_change_password" = false
         AND EXISTS (SELECT 1 FROM "staff_profiles" sp WHERE sp."user_id" = u."id")
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "users" DROP COLUMN IF EXISTS "must_change_password"`,
    );
  }
}
