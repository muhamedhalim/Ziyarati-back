# Valkey AUTH token rotation (audit task T-001)

**Why:** the production AUTH token is recoverable from public git history (commit `7080b58`, `tfplan-rds` / `tfplan-nat`) and `AuthTokenLastModifiedDate` is still 2026-10-08. Treat the old token as burned.

**Who runs it:** the AWS administrator (PowerShell, `--region eu-central-1`; Git Bash `aws` hangs here). Nothing in this file contains a secret. Never paste a token into chat, a ticket or a log. Never run `terraform plan -out=...` (a plan file embeds state).

**Mechanism already in the repo:** `modules/elasticache/main.tf` sets `auth_token = random_password.auth.result` with `auth_token_update_strategy = "ROTATE"`. `ROTATE` makes ElastiCache accept the old AND the new token at the same time, so there is no downtime window. A later `SET` drops the old one. The `redis-url` secret is written by Terraform from the same password (`modules/secrets/main.tf:32-34`).

Expected impact: none for users. API and worker reconnect on restart. BullMQ and the Socket.IO Redis adapter reconnect automatically.

## 0. Before you start

1. Confirm nobody is mid-deploy: latest `Deploy backend (AWS)` run is complete.
2. Make sure no deploy runs during the procedure.
3. Record the starting state (read-only):

```powershell
aws elasticache describe-replication-groups --region eu-central-1 --query "ReplicationGroups[].[ReplicationGroupId,AuthTokenLastModifiedDate]" --output text
aws secretsmanager describe-secret --region eu-central-1 --secret-id zt/production/redis-url --query "LastChangedDate" --output text
```

## 1. ROTATE: add the new token (old one still works)

From `infra/terraform/environments/production`, with `TF_VAR_account_id` set:

```powershell
terraform plan -lock=false -input=false "-replace=module.platform.module.elasticache.random_password.auth" "-target=module.platform.module.elasticache" "-target=module.platform.module.secrets"
```

Review: only `random_password.auth` (replace), the replication group (in-place `auth_token`), and the `redis-url` secret version should change. If anything else appears (the plan has known pre-existing drift), stop and narrow `-target`. Use the module path that `terraform state list | findstr random_password` prints if the address above differs.

Apply with the same flags (`terraform apply` instead of `plan`, no `-out`):

```powershell
terraform apply -input=false "-replace=module.platform.module.elasticache.random_password.auth" "-target=module.platform.module.elasticache" "-target=module.platform.module.secrets"
```

Verify: `AuthTokenLastModifiedDate` is now later than 2026-11-09, `zt/production/redis-url` `LastChangedDate` updated, replication group status `available`.

## 2. Move workloads to the new token

Force a new deployment of both services (they read the secret at task start):

```powershell
aws ecs update-service --region eu-central-1 --cluster zt-production --service zt-production-api --force-new-deployment --query "service.deployments[0].rolloutState"
aws ecs update-service --region eu-central-1 --cluster zt-production --service zt-production-worker --force-new-deployment --query "service.deployments[0].rolloutState"
```

Wait until both services show `PRIMARY ... COMPLETED` with desired = running:

```powershell
aws ecs describe-services --region eu-central-1 --cluster zt-production --services zt-production-api zt-production-worker --query "services[].[serviceName,desiredCount,runningCount,deployments[0].rolloutState]" --output text
```

Functional checks (no secrets printed):
- `curl -s https://api.ziyaratech.com/api/v1/health` returns `status ok`.
- Sign in on the web app once (touches the lockout/refresh state in Valkey).
- CloudWatch Logs (`/ecs/zt-production-worker` or your log group): no `NOAUTH` / `WRONGPASS` / `ECONNREFUSED` in the last 10 minutes. Use Logs Insights with `fields @message | filter @message like /WRONGPASS|NOAUTH/ | limit 20`.
- One queued job completes (send a test notification or trigger any worker-backed action).

## 3. SET: drop the old token

Only after step 2 is green on every task. Two options:

**A (Terraform, preferred, state stays truthful):** with the module at its resting value `"SET"` (the repo default since 2026-11-11), the sequence is: set `"ROTATE"` and generate the new `random_password`, apply (both tokens valid), roll the services, then set `"SET"` again, plan with the same `-target=module.platform.module.elasticache` flags and apply. The resting value must be `"SET"` so a plain apply shows no change.

**B (CLI, no code change):** read the new token from the secret into a variable without printing it and call `modify-replication-group --auth-token-update-strategy SET`. Prefer A; B risks shell history exposure.

Verify: `AuthTokenLastModifiedDate` updated again; a connection using the old token is refused (test from a temporary ECS Exec/bastion session using the old value only if you saved it; otherwise rely on the AWS state change).

## 4. Close out

- [ ] Repo made private (task T-002) or history rewritten; the old token is treated as burned either way.
- [ ] Delete local `tfplan*` files under `infra/terraform/environments/production/`.
- [ ] Update `docs/archive/quality/2026-11-08-remediation-verification-audit.md` item I-10 with the new `AuthTokenLastModifiedDate` (archived 2026-12-19; git-ignored, local copy).
- [ ] Record the date/time and operator in the incident log (`INCIDENT-RESPONSE.md` section 3, priority P2: secret exposure, no evidence of use).

## Rollback

While the strategy is `ROTATE`, both tokens work, so a failed rollout can be reverted by restarting tasks with the previous task-definition secret version (`aws secretsmanager list-secret-version-ids`, then `update-secret-version-stage`). After `SET` there is no rollback to the old token by design; generate and apply a new one.
