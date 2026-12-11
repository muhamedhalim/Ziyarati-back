/**
 * Browser-E2E harness ONLY — seeds two clinics for the frontend's
 * `e2e/whatsapp-signup` Playwright suite (Embedded Signup, mocked Meta).
 *
 *   ts-node -T -r tsconfig-paths/register test/browser-harness/seed-whatsapp-signup-clinics.ts <out.json>
 *
 * Each clinic is APPROVED + active with one owner (the pre-seeded system
 * `owner` role, which carries `whatsapp.accounts.manage`), mirroring
 * `test/utils/whatsapp-e2e-app.ts#createOwnerFixture` but with a real bcrypt
 * password so the browser signs in through the real `/auth/login`.
 *
 * Passwords are random per run and written ONLY to <out.json> (the caller
 * passes a path outside the repo). Refuses NODE_ENV=production and any
 * DATABASE_URL that is not on a loopback host — it is for a throwaway database.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import * as bcrypt from 'bcrypt';

import { SeedDataSource } from '../../src/seed/data-source';
import { Tenant } from '../../src/entities/SaaS-Core/Tenant';
import { User } from '../../src/entities/Auth&RBAC/User';
import { UserRole } from '../../src/entities/Auth&RBAC/UserRole';
import { Role } from '../../src/entities/Auth&RBAC/Role';
import { TenantApprovalStatus } from '../../src/entities/enums';

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out)
    throw new Error('usage: seed-whatsapp-signup-clinics.ts <out.json>');
  if (process.env.NODE_ENV === 'production')
    throw new Error('refusing NODE_ENV=production');
  const host = new URL(process.env.DATABASE_URL ?? 'postgres://x@invalid/x')
    .hostname;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`refusing non-loopback DATABASE_URL host "${host}"`);
  }

  await SeedDataSource.initialize();
  try {
    const role = await SeedDataSource.getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: 'owner' })
      .andWhere('r."tenantId" IS NULL')
      .getOne();
    if (!role)
      throw new Error('system role "owner" missing — run `npm run seed` first');

    const clinics: Record<
      string,
      { tenantId: string; email: string; password: string }
    > = {};
    for (const label of ['a', 'b']) {
      const suffix = `${label}-${randomUUID().slice(0, 8)}`;
      const tenant = await SeedDataSource.getRepository(Tenant).save(
        SeedDataSource.getRepository(Tenant).create({
          name: `WA E2E Clinic ${label.toUpperCase()}`,
          slug: `wa-e2e-${suffix}`,
          contact_email: `wa-e2e-${suffix}@example.test`,
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      );
      const password = randomBytes(18).toString('base64url');
      const users = SeedDataSource.getRepository(User);
      const user = await users.save(
        users.create({
          tenant: { id: tenant.id } as Tenant,
          email: `owner-${suffix}@example.test`,
          full_name: `WA E2E Owner ${label.toUpperCase()}`,
          is_active: true,
          password_hash: await bcrypt.hash(password, 10),
        } as Partial<User>),
      );
      await SeedDataSource.getRepository(UserRole).save(
        SeedDataSource.getRepository(UserRole).create({
          user: { id: user.id } as User,
          role: { id: role.id } as Role,
        }),
      );
      clinics[label] = { tenantId: tenant.id, email: user.email!, password };
    }
    writeFileSync(out, JSON.stringify(clinics, null, 2));
    console.log(`seeded 2 clinics → ${out}`);
  } finally {
    await SeedDataSource.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
