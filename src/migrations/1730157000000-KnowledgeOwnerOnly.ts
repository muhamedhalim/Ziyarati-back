import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Clinic knowledge becomes OWNER-managed only.
 *
 * Revokes `ai.knowledge.manage` and `ai.training.manage` from every SYSTEM
 * role except `owner` and `super_admin` (today that is exactly `manager`, see
 * ROLE_PERMISSIONS in rbac.constants.ts). Read access is untouched.
 *
 * WHY A MIGRATION: `SEED_ON_STARTUP=false` is the production setting, so a
 * change made only in rbac.constants.ts never reaches a production database.
 * This is a REVOKE, so it needs no self-seeding of roles/permissions — it is a
 * no-op where the grants or roles do not exist.
 *
 * Tenant CUSTOM roles are deliberately not rewritten here (they are the
 * clinic's own configuration); they cannot write knowledge anyway, because
 * every knowledge write route is also pinned to the owner role
 * (`@Roles(ROLE.OWNER)`), checked server-side.
 *
 * `down()` restores the two grants to `manager` (existence-checked).
 */
export class KnowledgeOwnerOnly1730157000000 implements MigrationInterface {
  name = 'KnowledgeOwnerOnly1730157000000';

  private static readonly SLUGS = ['ai.knowledge.manage', 'ai.training.manage'];

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM "role_permissions" rp
        USING "roles" r, "permissions" p
        WHERE rp."roleId" = r.id
          AND rp."permissionId" = p.id
          AND r."tenantId" IS NULL
          AND r.slug NOT IN ('owner', 'super_admin')
          AND p.slug = ANY($1::text[])`,
      [KnowledgeOwnerOnly1730157000000.SLUGS],
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT INTO "role_permissions" ("roleId", "permissionId")
       SELECT r.id, p.id
         FROM "roles" r
         JOIN "permissions" p ON p.slug = ANY($1::text[])
        WHERE r.slug = 'manager' AND r."tenantId" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "role_permissions" x
             WHERE x."roleId" = r.id AND x."permissionId" = p.id
          )`,
      [KnowledgeOwnerOnly1730157000000.SLUGS],
    );
  }
}
