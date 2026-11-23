/**
 * SIA-10 — the privilege boundary of the database runtime role.
 *
 * Kept outside `src/migrations/` on purpose: TypeORM loads every exported function of a
 * migration file as a migration class. Used by migration `1730186000000-DbRuntimeRole`
 * and by `test/integration/db-runtime-role.int-spec.ts`, so the applied boundary and the
 * tested one cannot drift. `infra/runbooks/sql/db-runtime-role.sql` applies the same set
 * for an operator who creates the role after that migration has already run.
 */

/** The non-owner login the API and worker use (infra/runbooks/db-runtime-role.md). */
export const DB_RUNTIME_ROLE = 'ziyarati_runtime';

/**
 * The runtime role's privileges, in order. Must be run by the owner of the schema and
 * its tables (the migration role). Grants exactly:
 *  - USAGE on the schema, never CREATE;
 *  - SELECT, INSERT, UPDATE, DELETE on every table; SELECT only on `migrations`;
 *  - USAGE, SELECT on every sequence (nextval for identity columns);
 *  - the same for every table and sequence the migration role creates later.
 * Never TRUNCATE, REFERENCES, TRIGGER, ownership or role membership.
 */
export function runtimeGrantStatements(
  role: string = DB_RUNTIME_ROLE,
): string[] {
  if (!/^[a-z_][a-z0-9_]*$/.test(role)) {
    throw new Error(`invalid role name "${role}"`);
  }
  return [
    `REVOKE ALL ON SCHEMA public FROM ${role}`,
    `GRANT USAGE ON SCHEMA public TO ${role}`,

    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
    // Migration history is read-only for the services.
    `DO $$ BEGIN
       IF to_regclass('public.migrations') IS NOT NULL THEN
         REVOKE INSERT, UPDATE, DELETE ON public.migrations FROM ${role};
       END IF;
     END $$`,

    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,

    // Objects the migration role creates from now on.
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
  ];
}
