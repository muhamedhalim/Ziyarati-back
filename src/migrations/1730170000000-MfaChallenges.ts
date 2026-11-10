import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F-38: database-backed MFA challenges. Each login/enrolment challenge token carries a
 * `jti` that points at one row here. The row makes the challenge single-use
 * (`consumed_at`, claimed atomically) and carries its own atomic failed-attempt
 * counter, so a captured challenge cannot be replayed or guessed against without bound.
 * Additive only: one new table. Idempotent.
 */
export class MfaChallenges1730170000000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "mfa_challenges" (
        "jti" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "purpose" varchar(16) NOT NULL,
        "failed_attempts" integer NOT NULL DEFAULT 0,
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "consumed_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_mfa_challenges" PRIMARY KEY ("jti"),
        CONSTRAINT "FK_mfa_challenges_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_mfa_challenges_user" ON "mfa_challenges" ("user_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_mfa_challenges_expires" ON "mfa_challenges" ("expires_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "mfa_challenges"`);
  }
}
