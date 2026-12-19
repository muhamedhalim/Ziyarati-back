# Capacity proof on staging (P2-6 / PERF-01, REL-03, REL-04)

Goal: see the autoscaling policies actually scale out and in, and check that the connection pool budget fits the
database. **Nothing here runs against production.** The k6 suite refuses an unlisted target
(`tests/load/helpers/guard.js`); read it before pointing it at the staging URL.

## 1. What is claimed today and what is proven

| Claim | Evidence today |
|---|---|
| API scales on CPU 60 %, worker on CPU 70 %, min 2/1, max 6/3 | configured and deployed; **never seen to scale out** (`infra/docs/archive/SCALING.md`, 2026-10; current settings in `infra/docs/ARCHITECTURE.md` §2.2) |
| Pool budget `6 x 2 x (10+2) + 3 x 2 x (10+1) + 10 = 220` fits `max_connections = 300` | arithmetic checked at plan time; the 14-day maximum was **27** connections |
| 220 connections fit the instance memory | **not true as a worst case** (see section 2) |

## 2. Pool budget versus database memory (estimate, to be replaced by the measurement below)

`db.t3.small` has 2 GB. A PostgreSQL backend holds roughly 5-10 MB when idle and more when it runs a query, and RDS
reserves about a quarter of memory for shared buffers. So 220 backends is about 1.1-2.2 GB on top of that: the
worst case (API at its 6-task maximum plus the worker at 3) is **not** safe on this instance even though it passes
the `max_connections` check. It does not matter at today's load (27 connections); it matters the moment the
autoscaler actually scales out. Choose one before growth, with the run below as evidence:

1. keep the instance and lower `api_max_count` / the pool sizes so the worst case is about 120 connections, or
2. raise the instance class (the original plan was `db.t4g.medium`, 4 GB) and keep the budget, or
3. add RDS Proxy (a larger change; only if connection churn, not memory, is the limit).

## 3. Run (about two hours, staging hours only)

1. `bash infra/scripts/staging-power.sh start` and wait for `zt-staging` services and RDS to be available.
2. Deploy the production image to staging (the deploy workflow supports the staging stack) and confirm readiness.
3. Open a recording window: CloudWatch dashboard `zt-staging` plus these read-only commands in a second terminal:
   - `aws ecs describe-services --cluster zt-staging --services zt-staging-api zt-staging-worker --query 'services[].[serviceName,desiredCount,runningCount]'`
   - `aws cloudwatch get-metric-statistics --namespace AWS/RDS --metric-name DatabaseConnections ...` (1-minute maximum)
   - `aws rds describe-db-instances` -> `FreeableMemory` via CloudWatch.
4. Drive load with `tests/load/scenarios/mixed-workload.js` from the lab (`tests/load/lab/README.md`) in three steps:
   ramp to 25 %, 50 %, 100 % of the target request rate, holding each for 10 minutes. Stop the load and watch scale-in.
5. Record, per step: request rate, p95/p99 latency, API task count and when it changed, database connections (max),
   freeable memory (min), CPU credit balance, 5xx count.
6. `bash infra/scripts/staging-power.sh stop`.

### 3b. Worker burst (GAP-15) - queue concurrency versus the worker's pool

Each worker task runs one consumer per queue, each up to `WORKER_CONCURRENCY` (default 5) jobs, plus
`CAMPAIGN_DISPATCH_CONCURRENCY` (default 25) for campaign recipients, against `worker_db_pool_max = 10` connections.
That is an upper bound of about 130 simultaneous jobs on 10 connections. Most jobs wait on a provider rather than
the database, so it is not a prediction, but nothing had measured where it breaks. The worker now logs the figures
on start (`app.startup.completed`: `worker_max_concurrent_jobs`, `worker_db_pool_max`,
`worker_pool_oversubscription_ratio`) and two alarms count the symptoms (`warning-db-pool-saturated`,
`warning-db-connection-timeouts`).

Run on staging after step 4, with the worker at its normal size:

1. Enqueue a burst across several queues at once: a campaign of about 2,000 recipients plus a reminder sweep and an
   analytics refresh (the campaign tooling in `tests/load/` can drive the recipients).
2. Watch `DbPoolSaturated` and `DbConnectionTimeouts` in the `ZiyaraTech/staging` namespace, queue age, and
   `JobRetries`.
3. If `DbConnectionTimeouts` is above zero, or the pool warning repeats for more than 10 minutes, lower
   `WORKER_CONCURRENCY` (and `CAMPAIGN_DISPATCH_CONCURRENCY`) in `app_environment` and repeat; if throughput is then too
   low, that is the evidence for splitting the dispatch queue (`WORKER_ROLE=dispatch`) or adding connection pooling
   (decision D-11). Do not simply raise `worker_db_pool_max`: the pool budget in section 1 is 220 of the 240 connections allowed, so
there is little headroom.

## 4. Pass criteria

- During the worker burst there were no `DbConnectionTimeouts`, and `DbPoolSaturated` cleared within 10 minutes.

- The API scaled out at least once and back in after the load stopped (cooldowns: out 60 s, in 300 s).
- p95 stayed under 1 s while scaling (alarm threshold `warning-api-p95-latency`).
- Database freeable memory never fell below 20 % and connections stayed under the `max_connections` budget.
- The NAT gateway recorded no `ErrorPortAllocation` (REL-03).

## 5. Record

File the result as `infra/runbooks/capacity-run-YYYY-MM-DD.md` with the table from step 5, the decision taken
from section 2 and the Terraform change (if any). Update the scaling row in `infra/docs/ARCHITECTURE.md` §2.2 with the measured result.
