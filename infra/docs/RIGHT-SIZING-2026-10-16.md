# Right-sizing for early-stage usage, 2026-10-16

Region `eu-central-1`, account `<account-id>`. **Status: Terraform edits and a reviewed plan are ready; the apply was
blocked by the session's permission classifier and has NOT run.** Nothing in AWS was changed by this task.
"Measured" = Cost Explorer / CloudWatch / AWS CLI. "Estimate" = my arithmetic from measured unit rates.

## 0. Outcome (applied 2026-10-16 after approval)
- Targeted `terraform apply`: 1 added, 1 changed, 1 destroyed (API task definition, Valkey node type). Follow-up targeted plan: "No changes".
- API: cloned live rev 19 (same image) as `zt-production-api:21` at 512/1024; rolling deploy COMPLETED, 2/2 running, both ALB targets healthy, `https://api.ziyaratech.com/api/v1/health` returned 200.
- Valkey: resized with `--apply-immediately`; both nodes now `cache.t4g.micro`, `available`, failover enabled.
- Worker unchanged (rev 17, 1/1). Only alarms in ALARM are the autoscaling scale-in `AlarmLow` ones (expected at low load).
- Not measured yet: the dollar savings. Check Cost Explorer for ECS and ElastiCache from 2026-10-17.
- Housekeeping: the Terraform-registered api revision uses image `:bootstrap`; never point the service at it, CI clones the latest revision and swaps the image.

## 0b. Second round (owner-approved: NAT 2 -> 1, RDS Multi-AZ -> Single-AZ), applied 2026-10-16 14:20-14:32 AST
- **NAT:** `nat_gateway_count = 2 -> 1`. NAT in eu-central-1a and its EIP destroyed; the 1a app route table now points at the surviving NAT (`nat-0d979127...`, eu-central-1c). All three app route tables default to that NAT; the S3 gateway endpoint is unchanged. **Incident during apply:** Terraform destroyed the NAT before updating the route, so the 1a app route table was a blackhole for roughly 1-2 minutes until a second targeted apply fixed it. Tasks in 1a had no outbound internet for that window; inbound ALB traffic and DB/Valkey were unaffected. Logs show no ETIMEDOUT/ECONNREFUSED/EAI_AGAIN in the following 20 min. Next time: update the route first (`-target` the route, then the NAT).
- **RDS:** applied with `aws rds modify-db-instance --no-multi-az --backup-retention-period 14 --apply-immediately`, not `terraform apply`, because a targeted apply would also have dragged in an unrelated `rds.force_ssl` parameter-group metadata change. Result: `db.t3.small`, Multi-AZ false, 50 GB unchanged, retention 14 days, status `available`, `LatestRestorableTime` populated, automated backup `active`. Data untouched, nothing deleted.
- **Downtime:** the instance stayed reachable via the writer; API/worker kept 2/2 and 1/1, ALB targets healthy, `/health` 200, no connection-reset errors in API or worker logs, but the 0 -> 14 retention switch can briefly freeze I/O. Whole modification took about 8 min (`modifying` 14:23 -> `available` 14:31). I ran it at about 14:23 AST, low traffic (peak 4.6 req/s measured earlier), not in the Friday 00:00 UTC maintenance window, which would have deferred it a week.
- **Terraform:** `terraform.tfvars` now `nat_gateway_count = 1`, `multi_az = false`, `backup_enabled = true` (retention 14), `apply_immediately = false`. Remaining plan diff on these resources is metadata only: `apply_immediately true -> false` on the instance, and the `rds.force_ssl` parameter `apply_method` (value unchanged). Applying them is a no-op for the database.
- **Estimated additional saving (not yet measured):** NAT about $38 + EIP about $3.7; RDS Multi-AZ about $30 compute + about $3.5 storage. About **$75/month**, so about $137/month with round 1. Backups up to DB size are free, so the re-enabled retention adds roughly nothing at 50 GB.
- **Risk accepted:** single NAT in 1c means a 1c outage stops egress (Tap, Meta, OpenAI, Resend, image pulls) for tasks in 1a/1b; single-AZ DB means an AZ or host failure causes downtime until RDS recovers it, with restore from backup/PITR (14 days) as the fallback. DR copy is still not configured (`dr_backup_region` empty).
- **Scale back:** set `nat_gateway_count = 2` / `multi_az = true` in tfvars, apply (route first), or `aws rds modify-db-instance --multi-az --apply-immediately`.

## 1. Live state vs Terraform (before the change) (measured, read-only)

| Resource | Live | tfvars | Note |
|---|---|---|---|
| RDS `zt-production-pg` | db.t3.small, Multi-AZ, 50 GB gp3, backup retention **0** | same | Already cut. CPU credits healthy (balance 195, rising). |
| Valkey `zt-production-valkey` | **cache.t4g.small** x2, failover on | cache.t4g.micro | Drift: cut never applied. |
| ECS api | 2 tasks, **1024 CPU / 2048 MB** (rev 19) | 512 / 1024 | Drift: cut never applied. |
| ECS worker | 1 task, 512 / 1024 | was 256 / 1024 | tfvars changed back to 512 (see section 3). |
| NAT gateways | 2 | `nat_gateway_count = 2` | Unchanged, needs approval. |
| ALB / WAF (count mode) / S3 gateway endpoint | present | | Unchanged. |

The full `terraform plan` shows 51 add / 8 change / 3 destroy. Almost all of it is the separate, uncommitted
logging-observability work (metric filters, alarms, log data-protection policies, SNS subscriptions) and is **not
cost related**, so I used `-target` instead of a full apply. The remaining drift is documented, not hidden.

## 2. Verified cost drivers (Cost Explorer, gross, Oct 1-16, credits excluded)

Total about $103. RDS $32.5 (almost all db.t3.medium Multi-AZ before the cut), ECS Fargate $24.9
(vCPU $20.4, memory $4.5), EC2-Other $18.6 (NAT hours $18.4, NAT data $0.11), ElastiCache $10.1,
ELB $4.8, public IPv4 $4.4, VPC other, WAF $3.6, CloudWatch $2.3, Secrets/KMS/Route53 about $1.4.

7-day utilisation (CloudWatch): API CPU avg 0.68%, memory max 13%; worker memory max 28%; Valkey memory max 2.9%
(31 MB), engine CPU max 1.4%; RDS CPU avg 4.8%, max 29.6%, 14 connections max.

## 3. Changes

| Change | Files / resources | Est. saving / month | Confidence |
|---|---|---|---|
| API task 1024/2048 -> 512/1024 (min 2 kept for AZ spread, max 6, CPU target 60% unchanged) | `terraform.tfvars`, `aws_ecs_task_definition.api`, then service re-point | about $41 | High (Fargate rates derived from this invoice: $0.0466/vCPU-h, $0.0051/GB-h) |
| Valkey cache.t4g.small -> micro, still primary + replica with failover | `aws_elasticache_replication_group.this` | about $21 | Medium (micro price assumed to be half of the invoiced small rate, $0.0288/node-h) |
| Worker kept at 512/1024 (tfvars had 256) | `terraform.tfvars` comment + value | $0 | Peaks of 64-74% of 0.5 vCPU would saturate 0.25 vCPU; it would only have saved about $8.5 |

Estimated total about **$62/month**. These are estimates; the first measured proof is Cost Explorer for the days
after the apply.

Validation done: `terraform fmt -check` clean, `terraform validate` OK, targeted plan = 1 add / 1 change / 1 destroy
(API task definition replace, Valkey in-place node type). No networking, security, data or DNS resources are touched.

### Apply steps still to run
1. `terraform apply tfplan` from `environments/production` with `-target=module.platform.module.ecs.aws_ecs_task_definition.api -target=module.platform.module.elasticache` (re-plan first if time has passed).
2. The ECS services ignore task-definition changes (CI-managed image), and Terraform registers the new revision with image `:bootstrap`. Do **not** point the service at it. Instead clone the live revision (`zt-production-api:19`, image `...backend:fbb5e0d4...`) with cpu 512 / memory 1024, then `aws ecs update-service --task-definition <clone>`. The service has `minimum_healthy 100% / maximum 200%` plus a circuit breaker, so this is a zero-downtime rolling swap.
3. Valkey: node type changes at the next maintenance window (`apply_immediately = false` in the module). For an immediate resize use `aws elasticache modify-replication-group --cache-node-type cache.t4g.micro --apply-immediately`, which fails over once (seconds of connection resets; the app reconnects).
4. Verify: `describe-services` (running = desired, no circuit-breaker trip), ALB target health, `/health`, worker logs, Valkey status `available` with 2 members, CloudWatch alarms not in ALARM.

Rollback: set the previous values in `terraform.tfvars` and repeat; both changes are reversible in minutes.

## 4. Safeguards retained
Multi-AZ RDS, Valkey replica and failover, 2 API tasks across AZs, WAF, both NATs, KMS, encryption, flow logs, alarms,
autoscaling (CPU-based, max 6 API / 3 worker), deployment circuit breaker. No data, backup or key was touched.

## 5. Deferred, needs your explicit approval

| Item | Est. saving | Risk |
|---|---|---|
| NAT gateways 2 -> 1 (`nat_gateway_count = 1`) | about $38 plus about $3.7 for the freed Elastic IP | One AZ failure cuts egress for private subnets (Tap, Meta, OpenAI, Resend). Largest remaining item; ECR/S3 already have a gateway endpoint for S3 only. |
| RDS Multi-AZ off | about $30 | AZ or host failure means downtime and no standby. Combined with backup retention 0 that is no recovery point. |
| RDS backups are currently OFF (trial flag) | costs a little more when on | Not a saving I would keep past launch; set `backup_enabled = true` before real patient data. |
| Worker 512 -> 256 | about $8.5 | See section 3. |
| Enhanced Monitoring / Performance Insights on RDS, 16 CloudWatch alarms | under $3 | Not worth reducing visibility. |

## 6. Scale-up checklist
- **API:** raise `api.cpu` to 1024/2048 when sustained CPU is over 40% at the autoscaling floor, or p95 latency rises, or the service runs at `max_count` for over 30 minutes. Raise `max_count` before cutting the CPU target.
- **Worker:** go to 1024 CPU or raise `max_count` when job retries, queue age, or CPU over 70% show up in the existing alarms.
- **RDS:** move to db.t4g.medium (or m-class) when CPU credit balance trends below about 50, CPU stays over 60%, `DatabaseConnections` nears 80% of `max_connections` (300), or free storage under 20%. Re-enable backups first. Pool budget in tfvars must stay under 80% of `max_connections`.
- **Valkey:** move back to cache.t4g.small when memory exceeds 60% of 0.5 GB (about 300 MB), engine CPU over 50%, or evictions appear.
- **NAT / networking:** watch `NatGateway` bytes and error port allocation before changing anything.
- Each change: edit `terraform.tfvars`, plan, apply, re-point services, verify as in section 3.
