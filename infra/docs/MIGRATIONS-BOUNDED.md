# Bounded migrations (P3-03)

> **Status refresh 2026-12-19.** `MIGRATIONS_ON_BOOT = "false"` is in the production tfvars, and APPLY-LOG records a production apply on 2026-11-24, after this setting was added. The value in the running task definition was not re-read for this refresh. The deploy order (migrate task, then rollout) is in [DEPLOYMENT.md §1](DEPLOYMENT.md#1-pipelines-verified-as-defined).

Status: code complete, unit- and script-tested offline. **`MIGRATIONS_ON_BOOT=false` is set in `environments/production/terraform.tfvars` (P1-8, 2026-11-14) and takes effect with the next gated Terraform apply.** The 2026-11-12 deploy ran the migrate task (exit 0) and the roll end to end, which is this document's own precondition below.

## What was wrong (W11)

* The migration advisory lock was taken with the blocking `pg_advisory_lock`. A process that could not get it
  (a long migration held by another task) waited forever: an API task sat in boot until ECS killed it for failing
  its health check; a deploy "hung" instead of failing.
* The deploy waited for the migrate task with `aws ecs wait tasks-stopped`, which gives up after about 10 minutes.
  A migration that legitimately needed longer aborted the **deploy** while the task kept running, and the next
  attempt could collide with it.
* Every API and worker task also migrated at boot, so schema changes could happen from many places.

## What it does now

| Piece | Behaviour |
|---|---|
| `acquireMigrationLock` (`src/config/run-migrations-with-lock.ts`) | Polls `pg_try_advisory_lock` every second until granted or `MIGRATION_LOCK_TIMEOUT_MS` passes (default **5 min** at boot, **30 min** for the migrate CLI). On timeout throws `MigrationLockTimeoutError` ("Nothing was changed", with a query to find the holder). A timed-out caller never runs migrations and never unlocks a lock it does not hold. A warning is logged every 30 s while waiting. |
| `MIGRATIONS_ON_BOOT` (`typeorm.config.ts`, `env.validation.ts`) | Default `true` = unchanged. Only the exact word `false` stops API/worker tasks from migrating at boot. |
| `wait-ecs-task.sh` (used by `ecs-deploy.sh`) | Polls the migrate task for `MIGRATE_TIMEOUT_SECONDS` (default **1800**). Exit `0` ok, `10` failed, `12` still running at the deadline, `13` AWS gave no usable answer. |
| Deploy on timeout (`12`) | The deploy **fails without rolling any service** (the old version keeps serving) and **does not stop the task** (killing a migration part-way can leave half-applied DDL). Re-run the deploy after the task has finished; migrations are idempotent and lock-protected. |

Tests: `src/config/run-migrations-with-lock.spec.ts`, `src/config/typeorm.config.spec.ts`,
`infra/scripts/tests/wait-ecs-task.test.sh` (run in the `terraform.yml` static job).

## Turning boot migrations off (not done, needs your decision)

Set in tfvars `app_environment`:

```hcl
app_environment = { MIGRATIONS_ON_BOOT = "false" }   # merge with the existing map
```

Do this only after a deploy has been watched end to end with the bounded waiter. Consequence to accept: a stack
created from scratch (disaster-recovery rebuild, RB-ECS-7) starts its tasks against an empty database and they
fail until `ecs-deploy.sh` has run the migrate task. After `terraform apply` in a rebuild, run the deploy
immediately.

Why it is not on by default: it changes how every task boots, and the only proof that nothing else depends on
boot-time migration is a real deploy.

## Lock waits and lock holds (infra readiness P1-5, 2026-12-14, specs/023 §13)

| Piece | Behaviour |
|---|---|
| `applyDdlLockTimeout` (`src/config/run-migrations-with-lock.ts`, applied by the boot runner AND `migrate.js run/revert`) | Every migration that runs in its own transaction starts with `SET LOCAL lock_timeout = '5s'`. An `ALTER TABLE` that cannot get its lock in 5 s fails instead of queueing (and making every later query on that table queue behind it); the transaction rolls back, the deploy stops before any service rolls, retry at a quieter time. `MIGRATION_DDL_LOCK_TIMEOUT` (`500ms`, `10s`, `1min`; `0`/`off` disables). A migration's own `SET LOCAL lock_timeout` still wins. |
| `transaction = false` migrations | **Not** given a lock timeout: they are the `CREATE INDEX CONCURRENTLY` ones, and a timeout in CONCURRENTLY's wait phase leaves an INVALID index that a later `IF NOT EXISTS` would silently skip. |
| `scripts/ci/check-migration-safety.cjs` (backend CI, PRs and pushes; existing P4-03 lint) | Now also fails a new/changed migration whose `up()` HOLDS a lock for a scan or rewrite on a table it did not create: `CREATE INDEX` without `CONCURRENTLY`, `FOREIGN KEY`/`CHECK` without `NOT VALID`, `DELETE`/`UPDATE` without `WHERE`. Reviewed exception for a known-small table: `// lock-ok: <reason>`. Destructive statements still need `// contract-phase: <reason>`. |

Expand / contract, in short: a release may only ADD (nullable or defaulted columns, new tables, indexes
`CONCURRENTLY`, constraints `NOT VALID` then `VALIDATE`), because a failed roll goes back to the PREVIOUS image on
the NEW schema. Drops, renames and type changes wait for a later release (at least one release and 24 h), with a
pre-migration recovery point (`PREDEPLOY_RECOVERY_POINT=on`) and the owner's sign-off. Large backfills run as
batched jobs, never inside a migration transaction. For reference, the existing 376-migration chain would
trigger the lock rules about 215 times (130 of them plain `CREATE INDEX`): harmless on the small tables of the
time, which is why only NEW migrations are judged.

## Not changed

* The migrate task's own timeout inside Fargate (none). (Lock waits are now bounded, above.)
* The 192-migration chain and its ordering. The `1730058000000-ReviewRequestDelaySettings` migration sorts before
  the latest applied ones; TypeORM applies out-of-order timestamps by name, but verify it on a restored copy of
  production before the first deploy of the review-request feature.
