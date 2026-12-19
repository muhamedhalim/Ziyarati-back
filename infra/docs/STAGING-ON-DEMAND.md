# Staging, on-demand architecture and cost

> **Reading this document (status note added 2026-12-10).** The "Status 2026-11-10" line just below was written
> *before* provisioning and is superseded by §10, which records the stack as applied on 2026-11-10. Keep three things
> apart:
>
> | Kind | What it covers | Where |
> |---|---|---|
> | Documented implementation | the design, cost model and lifecycle | §1–§9 |
> | Verified configuration | Terraform root, `staging-power.sh` and its offline tests, `staging-power.yml` | checked against the code on 2026-12-10 and re-checked 2026-12-19 (static only: same account as production, schedule every 6 h, `STAGING_MAX_HOURS` default 8) |
> | Operational status (running or stopped **now**) | **not recorded in this document** | ask AWS: `bash infra/scripts/staging-power.sh status` (read-only) |
>
> Staging is designed to be **stopped when idle**, with an 8-hour auto-stop, but that guard runs from GitHub only once
> `STAGING_TF_ROLE_ARN` exists (§10). Never assume it is running or stopped without running `status`.
> The step-by-step operator guide is in `infra/terraform/README.md` ("On-Demand Staging Environment").

Status 2026-11-10: **design approved; tooling implemented and tested offline; nothing is provisioned, no Terraform was
planned or applied, production was not touched.** Provisioning waits for the items in section 7 (domain, written region
approval, budget ceiling).

| Piece | File | Evidence |
|---|---|---|
| Start/stop/guard/dns-sync with staging-only guards | `infra/scripts/staging-power.sh` | `infra/scripts/tests/staging-power.test.sh`: 32 offline scenarios (run in a Debian container with `jq`) |
| Manual + scheduled GitHub Actions | `.github/workflows/staging-power.yml` | not run yet (needs `STAGING_TF_ROLE_ARN`) |
| State bucket + KMS for staging only | `infra/terraform/environments/staging-state/` | `terraform validate` |
| Shared-account safety (baseline off, own ECR repo, pinned account) | `environments/staging/main.tf`, `modules/platform` (`ecr_repository_name`, default unchanged) | `terraform validate`, platform tests 22/22, `staging-isolation.spec.ts` |
| Stop is machine-checked | `staging-power.sh` `ALLOWED_DESTROY` | the test proves a plan deleting RDS, S3 or KMS aborts before apply |

Implementation note: instead of threading a `staging_active` flag through the shared ALB/WAF/ECS/Valkey modules (which would
move addresses in production state), the script stops staging with a **targeted destroy of exactly the ephemeral addresses**
read from the staging state, and starts it with a normal full apply that recreates what is missing. Production modules are
unchanged. Targeted apply is normally discouraged; here it is bounded by the allow-list check on the plan JSON, and the
start plan must contain no deletes.
Prices are AWS list prices for eu-central-1 from memory, rounded. Confirm with the AWS Pricing Calculator and with
`terraform plan` before approving. Findings F-12, F-42, F-14.

## 1. Facts found while reviewing the existing staging root

| # | Fact | Consequence |
|---|---|---|
| 1 | `ziyaratech-staging.com` does not resolve (NXDOMAIN, 2026-11-10). You will register it. | ACM certificates cannot validate until it exists and DNS is delegated. |
| 2 | The account `<account-id>` is shared with production. `bootstrap/` assumes one account per environment and creates the account-wide GitHub OIDC provider. | Do **not** run `bootstrap` for staging. Create only a staging state bucket and KMS key by hand (section 6). Reuse the existing OIDC provider (the staging root already references it by ARN). |
| 3 | The staging root does not pass `enable_account_baseline`, and the platform default is `true`. | In the shared account it would try to create a second CloudTrail, GuardDuty detector, Access Analyzer and Budget. The staging root must set it to `false`. |
| 4 | `approved_regions = []` in staging, so every plan fails closed. | Needs your written region approval (not given yet). |
| 5 | `ALB`, `WAF`, `ElastiCache` and `NAT` are plain resources inside `modules/platform`; ECS and the redis-url secret depend on them. | Making them stoppable needs a `staging_active` switch (section 3), not just a script. |
| 6 | Interface endpoints default to `false` (no idle charge). RDS `deletion_protection=false` in staging. | Good for cost; keep it. |

## 2. What costs money while idle, and what to do

| Resource | Can AWS stop it? | Idle cost if left | Plan |
|---|---|---|---|
| ECS Fargate (API, worker) | scale to 0 | $0 | desired = 0 while stopped |
| RDS PostgreSQL db.t4g.micro | **Yes**, `stop-db-instance` (storage kept). AWS **auto-starts it after 7 days** | compute $0, storage ~$2.7 | stop it; a scheduled guard re-stops it |
| ElastiCache Valkey | **No stop.** Only delete (with final snapshot) | ~$12.5/mo | **delete on stop, create on start** (empty). It holds only queues, sessions and rate-limit counters, so nothing durable is lost; users are signed out and queued jobs are dropped. Option B: keep it always on (+$12.5/mo) |
| NAT gateway | No | ~$41/mo (gateway + public IP) | **destroy on stop, create on start** |
| ALB (+ 2 public IPv4) | No | ~$32/mo | **destroy on stop, create on start** |
| WAF web ACL (attached to the ALB) | No | ~$15/mo | destroyed with the ALB, recreated on start |
| S3 uploads, ECR, KMS keys, Secrets, log groups, alarms, VPC, subnets, IAM | always on | ~$8-9 total | stay (this is the "data persists" set) |

The only way to make the persistent set cheaper is deleting secrets or keys, which would break "data persists". I do not recommend it.

## 3. How stop and start work

One Terraform stack, one new variable `staging_active` (bool). Persistent resources ignore it. `count = var.staging_active ? 1 : 0`
goes on: ALB, WAF and its association, ElastiCache, the NAT gateway(s) (`nat_gateway_count` already supports 0), the ECS
services, and the alarms that reference the ALB. The redis-url secret object persists; its value is rewritten on every start.

**Start** (`staging-start`, GitHub Actions `workflow_dispatch`, environment `infra-staging` with you as reviewer; or
`infra/scripts/staging.sh start` from your shell):
1. Refuse to run unless the AWS account (STS) is the pinned `EXPECTED_ACCOUNT` and the stack/state is staging.
2. `aws rds start-db-instance`, wait for `available`.
3. `terraform apply -var staging_active=true` (NAT, ALB, WAF, Valkey, ECS services). Plan summary is printed and must show
   zero changes to persistent resources.
4. Run the migration task, wait for exit code 0.
5. Wait for ECS services stable, then verify: `/api/v1/health` 200 over HTTPS, readiness with the metrics token (database
   and Redis up), WebSocket handshake, worker health. Fail the run if any check fails.
6. Update DNS: Route 53 alias for `api.` to the new ALB. The ALB hostname changes on every start, so the staging zone
   should be in **Route 53** ($0.50/mo): delegate the registered domain's nameservers to it once. (A registrar-side CNAME
   would need a manual edit per session.)
7. Record the start time (SSM parameter) for the auto-stop timer.

**Stop** (`staging-stop`, same triggers):
1. `terraform apply -var staging_active=false` (destroys ECS services, ALB, WAF, Valkey with final snapshot, NAT). A plan
   guard fails the run if the plan would destroy RDS, S3, KMS, secrets, ECR or the state.
2. `aws rds stop-db-instance` (not delete).
3. Print a verification: ECS running tasks 0, no ALB, no NAT, no ElastiCache group, RDS `stopped`.

**Safety net** (`staging-guard`, scheduled every 6 hours, read-only unless needed): if staging has been active longer than
`STAGING_MAX_HOURS` (default 8) it runs the stop job; if RDS shows `available` while staging is inactive (AWS restarted it
after 7 days) it stops it again.

Shutdown never deletes the database, bucket, secrets, KMS keys, ECR or Terraform state. The Valkey final snapshot is kept.

## 4. Estimated cost

Running cost per hour (list price, rounded):

| Item | $/hour |
|---|---|
| NAT gateway + public IPv4 | 0.057 |
| ALB + 2 public IPv4 + LCU | 0.045 |
| WAF (web ACL + rules, prorated) | 0.021 |
| RDS db.t4g.micro | 0.018 |
| ElastiCache cache.t4g.micro | 0.017 |
| Fargate API 0.5 vCPU/1 GB + worker 0.5 vCPU/1 GB | 0.057 |
| **Total running** | **about 0.215** |

Cost while stopped (monthly): RDS storage 20 GB ~2.7 · KMS keys ~2 · Secrets (about 8) ~3.2 · S3 + ECR + log groups ~1 ·
CloudWatch alarms ~1.5 · Route 53 zone 0.5 · domain registration ~1 (amortised) · Valkey snapshot ~0.1 → **about $12 per month**.

| Usage per month | Running | Plus idle | **Total** |
|---|---|---|---|
| 5 hours | 1.1 | 12 | **~$13** |
| 10 hours | 2.2 | 12 | **~$14** |
| 40 hours (a heavy week) | 8.6 | 12 | ~$21 |
| For comparison: always on | 157 | 12 | ~$170 |

Not included: data transfer beyond a few GB, Tap sandbox (free), Strix quota, SES (negligible). A security-test day with
many requests adds cents, not dollars.

## 5. Data persistence

| Data | While stopped | Notes |
|---|---|---|
| PostgreSQL (synthetic data) | **kept** (RDS stopped, 7-day backup retention, final snapshot on any destroy) | AWS restarts a stopped instance after 7 days; the guard stops it again. |
| S3 uploads | **kept** | versioned, KMS. |
| Secrets, KMS, ECR images | **kept** | |
| Valkey (queues, sessions) | **not kept**, recreated empty | snapshot taken but not auto-restored; say if you want restore-on-start. |
| Terraform state | **kept** | separate staging bucket. |

## 6. Isolation from production (to be enforced by the work, not assumed)

- Own VPC `10.30.0.0/16`, own RDS, Valkey, bucket, KMS, `zt/staging/*` secrets, ECR repository name `ziyaratech/backend` is
  shared per account today, so staging gets its own repository (`ziyaratech-staging/backend`) to avoid sharing images.
- Own state bucket `zt-staging-tfstate-<account-id>` and KMS key, created by hand (not `bootstrap`). The apply role/user
  for staging gets a policy limited to `zt-staging-*` resources if feasible; the current `ziyarati-terraform` user is an
  account admin, so isolation is by procedure and the guard checks, not by IAM, until that is narrowed.
- `enable_account_baseline = false`; no secrets copied from production; `TAP_ENV=sandbox`; patient payments flags `false`;
  synthetic data only; `NODE_ENV=production`, `SEED_ON_STARTUP=false` so no default admin exists (the first staging admin is
  created by the operator command with a generated password).
- Guard script and workflow refuse any `terraform` command whose working directory or state key is not staging.

## 7. What I need from you before any implementation

1. **Approve this architecture** (or choose Valkey always-on, or no WAF in staging to save ~$0.02/h).
2. Register `ziyaratech-staging.com`; tell me when it exists. I will create the Route 53 zone and you delegate the nameservers.
3. **Written approval of `eu-central-1` for staging.** Your last answer changed the architecture but did not approve the region.
4. A monthly budget ceiling. The estimate is about $14, the existing tfvars budget alert is $200; I suggest $40.
5. Confirm the Valkey choice in section 2 and the `STAGING_MAX_HOURS` default of 8.

## 8. Work after approval (order)

State bucket and key by hand (you run, or approve me running) · `staging_active` refactor with Terraform tests ·
`enable_account_baseline=false` · `staging.sh` and the three workflows · plan review · first apply · verification
report (API, worker, database, Redis, S3, HTTPS, WebSocket, Tap sandbox, tenant isolation, no production credentials) ·
rollback drill · restore drill · retention dry-run and deletion on synthetic data · tabletop · dynamic security test ·
Multi-AZ and DR assessments.

## 9. Decisions of 2026-11-10 and plan review (nothing applied)

| Decision | Value |
|---|---|
| Staging host | `ziyaratech-staging.ziyaratech.com` (API `api.…`, app `www.…`); no domain registered |
| Region | `eu-central-1`, in staging `approved_regions` |
| Budget ceiling | $20/month |
| Operation | on demand, 8-hour auto-stop |
| Account | shared with production, isolation by names, own state, own ECR, `enable_account_baseline=false` |

**DNS inspection (read-only).** `ziyaratech.com` is served by **Vercel DNS** (`ns1/ns2.vercel-dns.com`), not Route 53 (the account has no hosted zone). A wildcard already resolves `*.ziyaratech.com` to Vercel, so the staging names currently point at Vercel. CAA allows `amazon.com`, so ACM can issue. There is no existing delegation for the staging name.

**Chosen DNS design.** Delegate only the staging subtree to Route 53: one Route 53 hosted zone `ziyaratech-staging.ziyaratech.com`, and **four NS records at Vercel** for the name `ziyaratech-staging`. An NS record beats the wildcard for that name and everything below it, so the ACM validation CNAME, the SES DKIM/MAIL FROM records and the `api.` record (whose target changes every start) all live in Route 53 and are written by `staging-power.sh dns-sync`. No other Vercel record changes and production DNS is untouched. The four nameserver values exist only after the zone is created (step 1 of the runbook), so they cannot be given before that.

**Risk accepted with this domain.** Production cookies are scoped to `ziyaratech.com`, so a browser signed in to production sends them to `*.ziyaratech-staging.ziyaratech.com`. Staging rejects them (different JWT secrets) but receives the header. Mitigations: staging cookies are scoped to the staging host only (pinned by `staging-isolation.spec.ts`), test in a browser profile that is not signed in to production, never use real accounts in staging. A staging host can still try to set cookies on the parent domain; staging code does not, and the CSRF token is session-bound.

**Plan review (read-only, local state, no remote write).** `terraform plan`: **226 to add, 0 to change, 0 to destroy**, 15 data reads. Every name is `zt-staging-*` or `ziyaratech-staging/backend`; the only account id is <account-id>; no production resource is referenced. Created: VPC, subnets, 1 NAT, ALB + WAF, RDS `db.t4g.micro` single-AZ encrypted private (7-day backups, no deletion protection), Valkey 1 node, ECS cluster with API and worker, 3 S3 buckets, 1 KMS key, 3 secrets, ECR, SES identity, 8 IAM roles. First plan produced 68 CloudWatch alarms ($6.80/month), a Route 53 health check and account-wide duplicate security alerts; staging now sets `minimal_alarms`, no external health check and no account-wide event rules, leaving 4 alarms. Default behaviour of the shared modules is unchanged (monitoring tests 8/8, platform 22/22).

**IAM review.** The 8 roles are task, execution, migrate, ops-execution, backup, RDS-monitoring and `zt-staging-github-deploy`. The deploy role trusts only `repo:<owner>/<repo>:environment:staging` through the existing OIDC provider and can push to the staging ECR repository, register task definitions, update the staging cluster and pass only the staging task roles. Applying needs an identity that can create all of the above; today that is the `ziyarati-terraform` admin user. A least-privilege apply role (`STAGING_TF_ROLE_ARN`) is still to be designed and is not required for the first apply from your shell.

**Cost (list price, rounded).** Stopped: RDS storage 2.7 + KMS keys 2.0 + secrets 1.6 + S3/ECR/logs 0.8 + alarms 0.4 + Route 53 zone 0.5 = **about $8/month**. Running: about $0.215/hour. 10 hours ≈ **$10**, 40 hours ≈ **$17**. The $20 ceiling is reached at roughly 55 running hours per month; the 8-hour guard caps one forgotten session at about $1.70.

## 10. Provisioned and verified (2026-11-10)

Account `<account-id>`, region `eu-central-1`, domain `ziyaratech-staging.ziyaratech.com`. API: `https://api.ziyaratech-staging.ziyaratech.com`.
Applied: state root (7 resources), ACM certificate (1), full stack (225, ECS at zero tasks), then task definitions / autoscaling in
targeted applies (the RDS parameter group shows a cosmetic in-place diff, `"0"` vs `"off"`, that was deliberately not applied by hand but is
applied by every `start`; it changes no effective value). Production was never targeted.

Operational facts learned while running it (all fixed in the scripts or recorded here):

- A real `stop` found two defects that the offline test could not: a stop must also be allowed to delete `aws_cloudwatch_dashboard` (it depends on
  ephemeral resources), and a cluster-mode-disabled Valkey group must be snapshotted through a member cache cluster, not the group id.
- The `start` verification parsed the API host from a URL in tfvars and picked up the path. It now uses `api.<domain>`.
- `jq` is required by `staging-power.sh` (the Debian/Ubuntu runner has it). On Windows Git Bash set `MSYS2_ARG_CONV_EXCL="/ziyaratech"` so the
  SSM parameter name is not rewritten to a Windows path.
- First deployment order that works: apply with ECS `desired_count = 0, min_count = 0` (`-var-file`), push the image, write the secrets, bootstrap
  the DB role (psql ops task), run `pg_stat_statements` once (`runbooks/sql/enable-pg-stat-statements.sql`, as admin), run the migrate task,
  point the services at the new task definition revision, then scale up. The services ignore `task_definition` and `desired_count` after creation.
- Test tenants cannot be approved without verification documents; staging test tenants are approved directly in the staging DB.

Not yet in place: an Actions role (`STAGING_TF_ROLE_ARN`), so the scheduled 8-hour guard does not run from GitHub yet; the Environment cost
allocation tag is inactive, so the tag-filtered budget `zt-staging-monthly` ($20) reads $0 until it is activated in Billing.

## 11. Best-practices audit (2026-12-10)

Static review against AWS Well-Architected, Terraform, Vercel/Next.js and OWASP/GitHub-Actions hardening guidance. **No AWS
runtime access was available** (the `ziyarati-terraform` user is denied staging reads; no operator session was opened), so every
AWS runtime check below is *Blocked*, not passed.

| Area | Finding | Status |
|---|---|---|
| Isolation | Own VPC, state bucket, KMS, `zt/staging/*` secrets, ECR repo, `enable_account_baseline=false`, account pin; cookies scoped to the staging domain (`staging-isolation.spec.ts`) | OK (static) |
| Data stores | RDS encrypted + `rds.force_ssl`, final snapshot on delete; Valkey TLS `required` + AUTH; S3 public-access block, TLS-only policy, KMS, versioning | OK (static). Trivy: no CRITICAL; HIGH findings are the documented `.trivyignore.yaml` exceptions |
| Edge | ALB TLS 1.3 policy, invalid headers dropped, desync defensive, HTTP→HTTPS; WAF in count mode | OK (static); WAF count mode is a staging choice |
| `staging-power.sh status` | AccessDenied printed as "rds missing / valkey none" | **Fixed**: reads distinguish not-found from unreadable; `start/stop/guard` refuse (49 offline tests) |
| `staging-power.yml` | `${{ }}` expanded inside `run:`; checkout token persisted | **Fixed**: values via `env:`, action re-validated, `persist-credentials: false` (`staging-power-workflow.test.cjs`, in CI) |
| Frontend topology | Separate Vercel project with `VERCEL_ENV=production`: indexable, canonical = production, Node 26, no staging domain | **Fixed** on that project + `SITE_INDEXING` code switch (README §F.2a); DNS CNAME pending (operator) |
| E2E | No automated check of a deployed staging | **Added** `Ziyarati-font/e2e/staging` + *Staging smoke* workflow |
| Image | `image_tag` `37d76fc6a065` (2026-11-10) is 148 commits behind `master` | Open: build/push/deploy needs AWS and approval |
| Auto-stop | Scheduled guard inactive (no `STAGING_TF_ROLE_ARN`) | Open: needs a least-privilege OIDC role (IAM, owner) |
| Cost visibility | `Environment` cost-allocation tag inactive, so `zt-staging-monthly` reads $0 | Open: Billing console (owner) |
| Vercel protection | Hobby plan: the staging production domain cannot be protected | Accepted (synthetic data only) |

