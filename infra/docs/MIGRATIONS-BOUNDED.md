# Bounded migrations (P3-03)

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

## Not changed

* The migrate task's own timeout inside Fargate (none), and statement/lock timeouts for individual migrations
  (a waiting `ALTER TABLE` can still queue behind a long transaction and block readers; use `lock_timeout` inside
  the specific migration when adding DDL to a busy table).
* The 192-migration chain and its ordering. The `1730058000000-ReviewRequestDelaySettings` migration sorts before
  the latest applied ones; TypeORM applies out-of-order timestamps by name, but verify it on a restored copy of
  production before the first deploy of the review-request feature.
