# Staging rehearsals before enabling the specs/023 features in production

Each rehearsal is an **AWS change to staging** and needs the owner's go for that session. Production changes come
only after the matching rehearsal is recorded as PASSED in `specs/023-infrastructure-readiness-dr/REPORT.md` §22, and
need their own go. Never `-auto-approve`. Staging holds **synthetic data only**; never restore production data there.

Common start: `infra/scripts/staging-power.sh start` (or the documented on-demand start), then from
`infra/terraform/environments/staging`:
```bash
terraform plan -var-file=terraform.tfvars -var-file=rehearsal-023.tfvars -out=rehearsal.plan
terraform show rehearsal.plan   # review: no "-/+", no destroy of data resources (the CI guard rules apply here too)
terraform apply rehearsal.plan
```
Common end: `terraform plan -var-file=terraform.tfvars` (no overlay) → review → apply, which turns every rehearsal
switch off again; then `staging-power.sh stop`. Record each result (date, who, outcome, timings) in REPORT §22.

---

## R0. NAT routing (owner decision: exactly one NAT gateway)

Nothing to enable: production already runs one NAT gateway and every private app subnet routes through it
(`modules/network/main.tf`: `nat_gateway_id = nat[0]` when the count is 1; production root validation refuses any
count other than 1). Read-only verification (production, operator role):
```bash
aws ec2 describe-nat-gateways --filter Name=state,Values=available \
  --query "NatGateways[].{id:NatGatewayId,subnet:SubnetId,ip:NatGatewayAddresses[0].PublicIp}"           # expect exactly 1
aws ec2 describe-route-tables --filters Name=tag:Name,Values="zt-production-app-*" \
  --query "RouteTables[].{rt:RouteTableId,nat:Routes[?DestinationCidrBlock=='0.0.0.0/0'].NatGatewayId|[0]}"  # every app RT -> that NAT
aws ec2 describe-route-tables --filters Name=tag:Name,Values="zt-production-data-*" \
  --query "RouteTables[].Routes[?DestinationCidrBlock=='0.0.0.0/0']"                                       # expect [] (data tier has no egress)
```
The same facts, plus the rest of the readiness evidence, in one read-only run (writes nothing to AWS):
`SECTIONS=readiness bash infra/scripts/post-apply-live-checks.sh > live-checks.txt` (section `R023-NAT`).
Outbound check without touching anything: the worker's provider-failure alarms and `ProviderFailures` metrics stay
quiet, and the canary is green. PASS = 1 NAT, every app route table points at it, data route tables have no default route.

---

## R1. ECS deployment rollback on alarms (P1-3)

**What is being proven:** (a) a deployment rolls back when `critical-api-5xx-rate` or `warning-alb-unhealthy-targets`
enters ALARM during the rollout; (b) a missing or misnamed alarm fails closed; (c) rollback touches task definitions
only, never the database; (d) `ecs-deploy.sh` / `wait-ecs-rollout.sh` report it correctly.

1. **Apply 1** (overlay as committed: `create_ecs_deployment_alarms = true`). Expect `+` two alarms
   (`zt-staging-critical-api-5xx-rate`, `zt-staging-warning-alb-unhealthy-targets`), nothing else.
   `aws cloudwatch describe-alarms --alarm-names zt-staging-critical-api-5xx-rate zt-staging-warning-alb-unhealthy-targets`
   → both exist, state OK or INSUFFICIENT_DATA.
2. **Apply 2** (uncomment `enable_ecs_deployment_alarms = true`). Expect `~ aws_ecs_service.api`
   (`deployment_configuration.alarms` added, `rollback = true`) and nothing else.
   `aws ecs describe-services --cluster zt-staging --services zt-staging-api --query "services[0].deploymentConfiguration.alarms"`.
3. **Record the baseline**: `migrate.js show` output through the migrate task (applied + pending migrations), the
   current task definition, the last-good SHA (`/ziyaratech/staging/last-good-sha`).
4. **Rollback test**: start a normal staging deploy of a harmless new image (same code, new tag). As soon as the new
   deployment is `IN_PROGRESS` (an alarm already in ALARM at the start is ignored by ECS), force the alarm:
   `aws cloudwatch set-alarm-state --alarm-name zt-staging-critical-api-5xx-rate --state-value ALARM --state-reason "R1 rehearsal"`.
   Expect: ECS marks the deployment `FAILED` and rolls back to the previous task definition; `wait-ecs-rollout.sh`
   exits 10 ("FAILED and the service was rolled back"); `ecs-deploy.sh` leaves the rollback to ECS (no second
   `rollback_services` on exit 10, specs/024 F09) and the deploy is reported FAILED; the last-good SHA is unchanged; the
   `ecs-deployment-failed` EventBridge mail arrives (staging mailbox cannot receive: check the SNS
   `NumberOfMessagesPublished` metric instead). Repeat with `zt-staging-warning-alb-unhealthy-targets`.
5. **Database untouched**: `migrate.js show` is identical to step 3, except migrations that the new image itself
   applied in its migrate step (none for a same-code image). Rollback never runs `down()`; that is by design
   (expand-only rule, MIGRATIONS-BOUNDED.md).
6. **Fail-closed checks**
   - Plan time (already proven in code): the monitoring module refuses to name an alarm it does not create
     (`terraform_data.deployment_alarms_exist`; tests `deployment_alarms_exist_in_minimal_mode`,
     `ecs_deployment_alarms_work_with_minimal_alarms`).
   - Runtime: point the service at a non-existent alarm **on staging only**, through the console
     (ECS → zt-staging → zt-staging-api → Update service → Deployment options → alarms: `zt-staging-does-not-exist`),
     then deploy. Record what ECS does: refuses the update, fails the deployment, or ignores the alarm. If ECS
     ignores it (fail-open), the plan-time guard is the only protection: record that in REPORT §22 and keep the rule
     "deployment alarms are only ever set through Terraform". Restore with a plain Terraform apply.
6b. **Timeout rollback (specs/024 F09)**: deploy a harmless new image with the repository variable
   `ECS_ROLLOUT_TIMEOUT_SECONDS=60` (shorter than one healthy rollout). Expect `wait-ecs-rollout.sh` exit 12, then
   `ROLLOUT NOT CONFIRMED (wait exit 12) - ROLLING BACK to …` and `ROLLBACK COMPLETE`; both services end on the
   previous task definition and the last-good SHA is unchanged. Delete the variable afterwards.
7. **Timing**: note how much longer a successful deploy takes with alarms on (ECS bake time) and check that
   `ROLLOUT_TIMEOUT_SECONDS` (`ecs-deploy.sh` → `wait-ecs-rollout.sh`) still covers it.

PASS = steps 4–6 behave as described, timings recorded. Then production: set `enable_ecs_deployment_alarms = true`
in the production tfvars (the alarms already exist there), reviewed plan (`~ aws_ecs_service.api` only), owner go.

---

## R2. Monthly restore validation (P1-4)

**What is being proven:** AWS Backup records the result (`ValidationStatus`); the validator logs in with the
snapshot-era master secret (AWSCURRENT, then AWSPREVIOUS); the restored copy is encrypted; migrations, key tables,
data keys (when field encryption is on) and optional freshness are checked; a failure pages; production is never
touched.

1. Uncomment the R2 block in `rehearsal-023.tfvars`; set `backup_restore_testing_schedule` to about 1 hour after the
   apply (UTC, one-off cron with the year). Apply. Expect `+` restore testing plan/selection, Lambda, its role/log
   group, EventBridge rule/target, alarm `zt-staging-critical-restore-validation-failed`, the validator ECS task
   definition; `~` the backup selection (staging now selects its RDS).
2. Create a recovery point now (staging RDS must be running):
   ```bash
   aws backup start-backup-job --backup-vault-name zt-staging-primary --resource-arn <staging RDS ARN> \
     --iam-role-arn <staging backup role ARN>
   aws backup list-backup-jobs --by-resource-arn <staging RDS ARN> --query "BackupJobs[0].State"   # wait for COMPLETED
   ```
3. At the scheduled time AWS restores the newest point into `awsbackup-restore-test-*`. Then:
   ```bash
   aws backup list-restore-jobs --by-created-after <today> \
     --query "RestoreJobs[].{id:RestoreJobId,s:Status,v:ValidationStatus,m:ValidationStatusMessage}"
   aws logs tail /aws/lambda/zt-staging-restore-validator --since 2h
   aws logs tail /ziyaratech/staging/ops --since 2h            # validator task output: each check, never row data
   ```
   Expect `ValidationStatus = SUCCESSFUL` and a message naming the KMS key ("storage encrypted (…)"). The task log
   shows one `integrity <table>: N index(es) verified, 0 heap problem(s)` line per core table (amcheck
   `bt_index_check` + `verify_heapam`, 2026-12-15). The Lambda fails a copy that is unencrypted or encrypted with
   any key other than staging's customer-managed key (`EXPECTED_KMS_KEY_ARN`).
4. **Secret versions**: the task log shows which master secret version logged in. If the staging secret has never
   rotated, AWSPREVIOUS does not exist yet: that is expected; record it.
5. **Negative test**: set `restore_validation_max_data_age_hours = 1` (staging's newest synthetic row is older than
   an hour), set the schedule ~1 h ahead again, apply, wait. Expect `ValidationStatus = FAILED`, the Lambda throws,
   and `zt-staging-critical-restore-validation-failed` goes to ALARM.
6. **Production isolation**: the Lambda refuses the production identifier and the task refuses the production
   endpoint (unit tests `index.test.mjs`, validator script tests); confirm in the task log that `PGHOST` was the
   `awsbackup-restore-test-*` endpoint.
7. End: plain apply without the overlay (removes the rehearsal resources; staging returns to `enable_aws_backup_plan
   = false`). Recovery points already in the staging vault stay until their retention ends (vault lock).

PASS = step 3 SUCCESSFUL, step 5 FAILED + alarm, step 6 confirmed. Then production:
`enable_restore_validation = true` (and, after launch, `restore_validation_max_data_age_hours = 192`), reviewed
plan, owner go. First production run: the 1st of the next month, 05:00 UTC; check `ValidationStatus` that day.

---

## R4. RDS Multi-AZ conversion and forced failover (P0-5 / P1-7 rehearsal)

**What is being proven:** the conversion is an in-place change (`~`, never `-/+`) with no outage; the endpoint
does not change; the app (keepalive + `query_timeout`, P0-3) reconnects within 3 minutes after a forced failover
and no request hangs past its timeout; backups keep working. Staging cost while it runs: about USD 0.02/h extra.

1. Baseline (read-only): `aws rds describe-db-instances --db-instance-identifier zt-staging-pg --query
   "DBInstances[0].[MultiAZ,AvailabilityZone,PendingModifiedValues,Endpoint.Address]"`. `PendingModifiedValues`
   **must be empty** (apply_immediately also applies anything pending). Start light load (k6 against staging).
2. Uncomment the R4 `db` block in `rehearsal-023.tfvars`. Plan. **Expect exactly**
   `~ module.platform.module.rds.aws_db_instance.this` with `multi_az: false -> true` and
   `apply_immediately: false -> true`; the guard lists it under REVIEW. Stop on anything else.
3. Apply. Watch `describe-events --source-identifier zt-staging-pg --duration 120`, status `modifying` →
   `available`, `WriteLatency`, `DiskQueueDepth`, API 5xx. Record the duration and the latency peak (this is
   the production window estimate, scaled by data size: staging 20 GB vs production 50 GB).
4. Forced failover (⚠ staging only): `aws rds reboot-db-instance --db-instance-identifier zt-staging-pg
   --force-failover`. Record: event time of "Multi-AZ instance failover started/completed", the first failed and
   the first successful request in the k6 output, readiness 503 → 200, and that no request ran longer than its
   `query_timeout`. PASS = app healthy ≤ 3 min after "failover completed", same endpoint, AZ swapped.
5. Confirm `SecondaryAvailabilityZone` is set and the next backup job in the staging vault COMPLETES.
6. End: comment the block out, plan (expect `multi_az: true -> false`, which the guard BLOCKS as a weakening:
   on staging pass `-var-file` only, review by eye, the CI guard is production-only), apply, stop staging.

Production afterwards (separate go): REPORT §6.5 change, low-traffic window (not Friday), manual snapshot first.

---

## R5. Valkey failover and delayed-job loss (P1-6)

**What is being proven:** how long queues and rate limiting are degraded by a Valkey failover, and which queued
work is lost. Code review 2026-12-15 (readiness finalization):
- Immediate jobs created through the transactional outbox are re-driven from PostgreSQL: safe.
- Scheduled notifications are rows in `notifications` with `scheduled_at`; the maintenance sweep
  `reapAndRequeue` re-enqueues due rows: safe (a late reminder at worst).
- **Delayed workflow actions are NOT recoverable.** `workflow.processor.ts` fans a run out into one BullMQ job
  per action with `delay = delayMinutes` (up to 43 200 min = 30 days). Only Valkey holds them; nothing in
  PostgreSQL re-enqueues an action whose time has passed. Replication is asynchronous, so a failover can drop the
  last writes, and a lost or rebuilt cluster drops every pending delayed action. The run then stays RUNNING forever.

Steps (staging, synthetic data):
1. Uncomment the R5 `redis` block (2 nodes, automatic failover). Plan: expect `~` on the replication group
   (`num_cache_clusters 1 -> 2`, failover and Multi-AZ on) and no replacement. Apply.
2. Create a test workflow with a 2-minute and a 60-minute delayed action and trigger 20 runs; create 20 scheduled
   notifications 10 minutes ahead. Record run ids and `bullmq` delayed counts (`/admin/queues` or `ZCARD
   bull:workflow:delayed` via the worker's redis-cli, read-only).
3. Failover (⚠ staging only): `aws elasticache test-failover --replication-group-id zt-staging-valkey
   --node-group-id 0001`. Record the time to "Failover complete", API 5xx/readiness, worker reconnect.
4. After 70 minutes: every notification sent once (dedupe counters), every workflow action executed once
   (`workflow_runs.results`). Any run still RUNNING with a missing action = confirmed loss.
5. Worst case: flush is NOT run. Instead reason from step 4 and the snapshot age (production keeps 7 daily
   snapshots; a cluster rebuilt from a snapshot has lost every delayed action created after it).
6. End: comment the block out, apply (back to one node), stop staging.

PASS criteria for production readiness: failover ≤ 2 min with no lost notifications. Delayed workflow actions:
expected to FAIL step 4 only for actions written in the last instant before the failover; the cluster-loss case
needs the proposed fix (a PostgreSQL-driven sweep that re-enqueues overdue missing actions; `claimAction` already
makes a duplicate delivery harmless). That fix is application code and needs the owner's go.

---

## R3. PostgreSQL 18

Not a switch: see `infra/docs/archive/POSTGRESQL-18-UPGRADE.md` §7 (staging rehearsal) — blocked first on the instance-class
check in §2 of that document.
