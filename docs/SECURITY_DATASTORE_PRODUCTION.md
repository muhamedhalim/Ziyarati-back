# Production datastore authentication (ZT-H03)

**Status**: operational procedure (verification steps), refreshed 2026-12-19 (see §2). No credential, connection string,
hostname or other deployment value is recorded here — this document describes what to verify,
never what the values are.

## 1. The local development configuration is development-only

`docker-compose.yml` (repository root of `Ziyarati-back`) defines **local development**
infrastructure only:

- PostgreSQL with `POSTGRES_USER=postgres` / `POSTGRES_PASSWORD=postgres`.
- Redis with no `requirepass` configured (no authentication at all).

**These values MUST NOT be treated as production security configuration.** They exist so a
developer can run `docker compose up` and have a working local stack with zero setup — nothing
more. The file itself now carries a comment block stating this explicitly (see
`docker-compose.yml`'s own `postgres`/`redis` service comments), so the statement is readable
at the point where a reader might otherwise assume the values are safe to copy.

## 2. What production requires

Production PostgreSQL and Redis MUST use:

- **Authenticated** access — a real, deployment-managed credential for each datastore, never
  the local development values above and never a hardcoded or default credential.
- **Deployment-managed** configuration — credentials sourced from the deployment platform's own
  secret management (environment variables injected by the orchestrator/host, a secrets
  manager, etc.), never committed to either repository.
- **Encrypted transport** — TLS/SSL for both PostgreSQL and Redis connections in any production
  or production-adjacent environment.

This document does not, and must not, assert what the actual production values are.

**Update 2026-12-19.** When this document was written, no deployment configuration existed in either repository. Since then the AWS deployment has been defined in `infra/terraform`, so the requirements above are now **TF-defined** [VERIFIED in code]:
- RDS sets `rds.force_ssl` (`modules/rds/main.tf`), and the master password is RDS-managed.
- Valkey requires TLS (`transit_encryption_mode = "required"`) and an AUTH token (`modules/elasticache/main.tf`).
- The connection strings live in Secrets Manager (`zt/<env>/database-url`, `zt/<env>/redis-url`) and are never in git.
- At boot in production, the application refuses to start unless exactly one of `DB_SSL_CA` and `DB_SSL_CA_CERT` is set (`src/config/env.validation.ts`). Database TLS therefore always validates the server certificate.

Whether the running instances match is still a runtime question. The procedure below is how an operator proves it ([NOT VERIFIED] on 2026-12-19). The wider picture is in [SECURITY.md](SECURITY.md) and [../infra/docs/SECURITY.md](../infra/docs/SECURITY.md).

## 3. Verification procedure

Run these against the **actual production datastore endpoints** (never against the local
`docker-compose.yml` stack, which is expected to fail these checks by design — that failure
would be evidence local dev config is not what's deployed, not a problem):

### PostgreSQL

```bash
# Confirm the server requires a password (should prompt or reject md5/scram
# auth without one — never accept "trust").
psql "host=<prod-host> port=<prod-port> user=<prod-user> dbname=<prod-db> sslmode=require" -c "SELECT 1;"

# Confirm the connection is actually encrypted, not merely permitted to be.
psql "host=<prod-host> ... sslmode=verify-full" -c "SHOW ssl;"
# Expect: ssl | on
```

Also confirm from the platform/orchestrator side (not the client) that the server's own
`pg_hba.conf`-equivalent (or managed-Postgres provider setting) does not permit an
unauthenticated or `trust`-based connection method for any production-reachable network path.

### Redis

```bash
# Without a password, this must be REFUSED.
redis-cli -h <prod-host> -p <prod-port> PING
# Expect: (error) NOAUTH Authentication required.

# With the real production credential and TLS, this must succeed.
redis-cli -h <prod-host> -p <prod-port> --tls -a "<the real credential, never pasted into a shared doc or chat>" PING
# Expect: PONG
```

### Recording the result

Record the outcome of this procedure (pass/fail per datastore, date, who ran it) in the
deployment/ops tracking system your team already uses for release verification — **not** in
either repository, since a completed verification record naming the real endpoints is itself
operational information that does not belong in source control. This mirrors the
post-deployment verification pattern `contracts/post-deployment-verification.md` (D6) already
establishes for header verification: implementation completion (this document existing, and the
compose file's comment being accurate) and deployment verification (an operator actually
running the checks above against the real production endpoints) are reported as **distinct
states** — see `evidence/closure-report.md`.

## 4. Why ZT-012's own e2e suite is not part of the normal CI PR stack (T153)

`test/database-tls.e2e-spec.ts` (ZT-012 — database TLS certificate validation) expects a
**hand-built, TLS-enabled Postgres fixture on a dedicated port** (a trusted-CA scenario, distinct
from the plain, unencrypted disposable `postgres:16` service container every other e2e suite —
including `010`'s own `backend-security-e2e` and `csp-browser-gate` CI jobs — uses). A disposable
CI service container has no mechanism to mount a custom CA/server certificate pair, so this
specific suite is **expected to fail** (`ECONNREFUSED`) against that stack — confirmed directly
during `010`'s own Phase 1 baseline (`specs/010-security-headers-and-regression-suite/evidence/baseline.md`
§8: 2 of 297 backend e2e tests fail this way, pre-existing, unrelated to `010`).

This is a **named, accepted limitation**, not a silently dropped check: `ZT-012`'s TLS
certificate-validation logic itself is still exercised by that spec file, which remains in the
repository and runs correctly against a real TLS-enabled Postgres instance. It is simply not
forced into every pull request, because doing so would require either committing a certificate
fixture (a real, if test-only, TLS artifact) or building custom CI infrastructure disproportionate
to what `010` — a headers feature — is scoped to add. To run it on demand: start a local Postgres
instance with `ssl = on` and a self-signed CA (see the spec file's own setup comment for the exact
fixture shape it expects), point `DATABASE_URL` at it, and run
`npx jest --config ./test/jest-e2e.json --runInBand database-tls`.
