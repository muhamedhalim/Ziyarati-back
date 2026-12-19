# PostgreSQL 18 upgrade assessment (RDS, eu-central-1)

| | |
|---|---|
| **Date** | 2026-12-14 (specs/023 round 4, §3) |
| **Decision asked** | Upgrade production RDS from PostgreSQL 17 to the latest supported 18 minor |
| **Recommendation** | **Do not upgrade now.** Stay on PostgreSQL 17 and take its latest minor (17.12) through the existing automatic minor upgrades. Re-check every quarter. The likely blocker is the instance class (§2), not the application |
| **Code status** | No Terraform engine change made (on purpose). Added: a weekly CI job that runs the whole migration chain on PostgreSQL 18 (`.github/workflows/postgres-18-compat.yml`) |
| **AWS status** | Nothing changed. Live version not read: this workstation is refused `rds:DescribeDBEngineVersions` / `DescribeDBInstances` |

Evidence labels: **[TF]** Terraform code, **[TEST]** run locally today, **[DOC]** AWS documentation / AWS What's New,
**[WEB]** third-party page, **[VERIFY]** the owner runs the read-only command in §9.

## 1. Current version

| Source | Value |
|---|---|
| Terraform [TF] | `engine_major_version = "17"` (production and staging tfvars); `engine_version = var.engine_major_version` with `ignore_changes = [engine_version]`; `auto_minor_version_upgrade = true`; `allow_major_version_upgrade = false`; parameter group `zt-production-pg17`, family `postgres17` |
| Last recorded AWS fact | 17.9 at the 2026-11-24 apply [AWS-rec]. Automatic minor upgrades may have moved it since |
| Live AWS | **[VERIFY]** `aws rds describe-db-instances --db-instance-identifier zt-production-pg --query "DBInstances[0].EngineVersion"` |
| Latest RDS minors | PostgreSQL 18.7 and 17.12 (AWS What's New, 2026-11-26) [DOC] |

## 2. Blocker: instance class support [DOC/WEB, VERIFY]

The AWS page "Supported DB engines for DB instance classes" lists PostgreSQL 18 only on the newest Graviton classes
(db.m9g, "18.1 and higher"); it does not list 18 for db.t3, db.t4g, db.m6g, db.m7g or db.m8g. A third-party guide
(Prisma) says the same (m9g, m8gd, r8gd only). Production runs **db.t3.small** and staging **db.t4g.micro**.

If that is still true, the upgrade forces a class change at the same time:

| Option | Rate (Frankfurt) [WEB] | Per month | vs today (t3.small, $30.7 Single-AZ) |
|---|---|---|---|
| db.m9g.large Single-AZ | ≈ $0.218/h | ≈ $159 | **≈ +$128** |
| db.m9g.large Multi-AZ | ≈ $0.436/h | ≈ $318 | **≈ +$257** (vs t3.small Multi-AZ $61.3) |

That is a 4–5× database cost for no feature the product needs today, and it would turn one change into two (class +
major version). **Check first** (read-only):
```bash
aws rds describe-orderable-db-instance-options --engine postgres --engine-version 18.7 \
  --db-instance-class db.t4g.small --region eu-central-1 --query "OrderableDBInstanceOptions[].{c:DBInstanceClass,maz:MultiAZCapable}"
aws rds describe-orderable-db-instance-options --engine postgres --engine-version 18.7 --region eu-central-1 \
  --query "OrderableDBInstanceOptions[].DBInstanceClass" --output text | tr '\t' '\n' | sort -u
```
If the first command returns an empty list, the blocker is confirmed; stay on 17. If burstable classes are listed,
continue with §3–§8.

## 3. Upgrade path [DOC, VERIFY]

The AWS upgrade-target table lists, from 17.9: 18.6, 18.4, 18.3, 17.11, 17.10 (the table may predate 18.7). Target
**the newest 18 minor offered as a valid target from the live version** — never a hard-coded patch:
```bash
aws rds describe-db-engine-versions --engine postgres --engine-version <live version> \
  --query "DBEngineVersions[*].ValidUpgradeTarget[?IsMajorVersionUpgrade==\`true\`].EngineVersion" --output text
```
If 18.7 is not a direct target from the live 17.x, first take the newest 17 minor (automatic or a minor upgrade),
then go straight to the newest 18.

## 4. Compatibility of this application

| Area | Finding | Evidence |
|---|---|---|
| **Migrations** | **The whole chain runs on PostgreSQL 18.6**: 305 migrations from an empty database plus the up/down/up and data checks of `scripts/verify-migrations.ts` — **227 passed, 0 failed** (pgvector/pgvector:pg18 container, removed afterwards; never the dev database). The repo has 376 files in `src/migrations`; 71 are spec files | [TEST] 2026-12-14 |
| Extensions | `uuid-ossp`, `btree_gist`, `pg_stat_statements`, `pg_trgm`, `vector` (pgvector). All exist for RDS PostgreSQL 18 [DOC]. RDS does **not** upgrade extensions: run `ALTER EXTENSION … UPDATE` afterwards (§8) | code, [DOC] |
| Removed / changed in 18 | No generated columns; `md5()` used only as a hash function (not for passwords; PG18 deprecates MD5 *password auth*, not the function); no `reg*` columns other than `regclass`; no logical replication slots; no `plrust`/`rdkit` | code search |
| Driver | `pg` 8.21.0, `typeorm` 1.1.2: both speak the v3 protocol PG18 still uses; the CI job proves TypeORM's migration runner and the entity checks on 18 | [TEST] |
| Auth | RDS uses SCRAM-SHA-256; the app connects with TLS (`rds.force_ssl=1`, CA verification) — unchanged by 18 | [TF] |
| Dev | `docker-compose` already uses `pgvector/pgvector:pg18` locally | repo |
| Must move to 18 with the upgrade | CI service images (`pgvector/pgvector:pg17`, `postgres:17`, enforced by `src/config/ci-workflow-pgvector.spec.ts` to equal the production major); the psql / restore-validator image `postgres:17-alpine` (`modules/ecs/variables.tf:252`) and runbooks (`pg_dump` 17 **cannot** dump an 18 server); parameter group family | repo |

Not covered by the test: query plans under real data volume (PG18 planner changes), and the app's runtime
queries beyond the migration/entity checks. The staging rehearsal (§7) covers those.

## 5. In place vs Blue/Green

| | In-place major upgrade | RDS Blue/Green |
|---|---|---|
| Downtime | **Yes**: the instance is unavailable for the whole `pg_upgrade` (typically 10–30 min at 50 GB; measured in the rehearsal). Multi-AZ does **not** shorten it: both nodes upgrade together | About 1 min at switchover (writes paused, connections dropped) |
| Endpoint / Terraform identity | Unchanged | Endpoint name kept after switchover, but the instance underneath is new (new resource id); Terraform needs a reviewed state reconciliation. **Risk of a `-/+` plan afterwards** |
| Prerequisites | Precheck passes (`pg_upgrade_precheck.log`), parameter group for 18 exists | Logical replication (`rds.logical_replication=1`, a **reboot**), a primary key on every table that gets UPDATE/DELETE, **no DDL** during the green phase (it breaks replication), no new partitions, no large objects created after start, unlogged tables not copied; not allowed with a custom option group + major upgrade |
| PITR | Not available during the upgrade; RDS takes snapshots before and after | History of the old instance does not carry over after switchover |
| Rollback | Only by restoring the pre-upgrade snapshot or PITR to a **new** instance (data after it is lost) | Before switchover: delete green. After: no automatic way back |
| Cost | None extra | A second full instance while both run |
| Fit here | **Recommended** when the upgrade is done: simplest, keeps the Terraform identity, short scheduled window at night (clinic traffic is near zero 00:30–02:30 UTC) | Not worth its risk (state reconciliation, DDL freeze across deploys, reboot) for a 50 GB database |

**Never** replace or recreate the production instance for an ordinary upgrade; an in-place `modify-db-instance` keeps
the identifier, endpoint, KMS key, backups and secrets.

## 6. Separate from Multi-AZ

Do not combine. Order: **Multi-AZ first** (online, P0-5), let it settle, then the major upgrade in its own window. A
major upgrade on a Multi-AZ instance still has downtime (both nodes upgrade). If the class must change for 18 (§2),
that is a third, separate decision.

## 7. Staging rehearsal (only after §2 says "supported")

Staging: synthetic data, on-demand start. Each step is an AWS change to staging and needs the owner's go.
1. Start staging. Record the live version, size, and the timings of a fresh manual snapshot.
2. Create the PG18 parameter group as a **copy of the pg17 settings** (`rds.force_ssl=1`, `max_connections`, log
   and statement-timeout settings, `shared_preload_libraries` incl. `pg_stat_statements`).
3. `aws rds modify-db-instance --db-instance-identifier zt-staging-pg --engine-version <newest 18 target>
   --allow-major-version-upgrade --db-parameter-group-name zt-staging-pg18 --apply-immediately`
   (the CLI, not Terraform: `ignore_changes = [engine_version]` means Terraform would never send the version).
4. Time the downtime (readiness 503 → 200); read `pg_upgrade_precheck.log` and the upgrade log.
5. Post-upgrade checklist (§8), then the staging smoke and e2e suites against staging.
6. Align Terraform: `engine_major_version = "18"` for staging, plus a one-off `import {}` block that adopts the
   `zt-staging-pg18` group made in step 2 (same name Terraform derives, so no second group is created). The plan must
   show **only**: import of the pg18 group (with at most `~` on its description/parameters), no change to
   `parameter_group_name` (already pg18), and `-` the old pg17 group. **Stop on any `-/+` of `aws_db_instance`.**
   Remove the `import` block after the apply.
7. Record the results in REPORT §22.

## 8. Post-upgrade checklist

- `select version();` shows the target minor.
- `ALTER EXTENSION "uuid-ossp" UPDATE; ALTER EXTENSION btree_gist UPDATE; ALTER EXTENSION pg_trgm UPDATE;
  ALTER EXTENSION vector UPDATE; ALTER EXTENSION pg_stat_statements UPDATE;` then `\dx` shows the new versions.
- `ANALYZE;` (PG18 carries most planner statistics over; run it anyway, it is cheap at this size).
- `node dist/src/migrate.js show` through the migrate task: no pending migrations, nothing new applied.
- Readiness 200; API smoke (`/api/v1/health`, public plans, discovery, `auth/me` 401); booking flow; AI knowledge
  search (pgvector index use); a queue job round trip.
- p95 latency and RDS CPU vs the 7-day baseline for 48 h; `pg_stat_statements` top queries compared with before.
- A manual snapshot and the next AWS Backup job reach COMPLETED; `LatestRestorableTime` advances (PITR back).
- Images moved to 18: CI services (and the spec's production-major rule), `psql_image`, runbooks; the
  restore-validator task works against a restored 18 copy (next restore test).
- Alarms quiet; Database Insights shows no new top waits.

## 9. Read-only commands for the owner

```bash
aws rds describe-db-instances --db-instance-identifier zt-production-pg \
  --query "DBInstances[0].{v:EngineVersion,class:DBInstanceClass,maz:MultiAZ,pg:DBParameterGroups[0].DBParameterGroupName,pending:PendingModifiedValues}"
aws rds describe-db-engine-versions --engine postgres --engine-version <live version> \
  --query "DBEngineVersions[*].ValidUpgradeTarget[*].{v:EngineVersion,major:IsMajorVersionUpgrade}"
aws rds describe-orderable-db-instance-options --engine postgres --engine-version 18.7 --db-instance-class db.t4g.small
aws rds describe-db-engine-versions --engine postgres --engine-version 18.7 --query "DBEngineVersions[0].SupportedFeatureNames"
```

## 10. Safest alternative (recommended now)

Stay on PostgreSQL 17: supported by RDS standard support until 2029 under the community lifecycle [DOC, VERIFY the
RDS end-of-standard-support date]. Keep `auto_minor_version_upgrade = true` so 17.12 arrives in the Friday maintenance
window (a few minutes of downtime on Single-AZ or Multi-AZ alike; plan it as maintenance). Keep the weekly PG18 CI job
green so that, when burstable classes support 18 or the cost makes sense, the upgrade is a rehearsal away.
