# Valkey failover drill: measuring queue loss (P1-6, then P1-8)

**Status:** procedure only. It has never been run.

**Where:** run it on **staging** first, during an on-demand window. Run it on production (P1-8) only after the staging result is recorded, in an announced window, with a separate go from the owner.

**Why:** ElastiCache Valkey replicates **asynchronously**. A failover can lose the last writes that clients were told had succeeded. This drill measures how many BullMQ jobs are lost and which kinds. It decides whether a re-drive tool is worth building.

## 1. What the code already recovers (checked 2026-12-14)

| Work | Where it lives | After Valkey loses the job |
|---|---|---|
| Outbox rows not yet published (`PENDING`, `PUBLISHING`) | Postgres `outbox_jobs` | **Recovered.** The relay publishes them later. Rows stuck in `PUBLISHING` go back to `PENDING` after 60 s (`OutboxRelayService.runRecovery`) |
| Outbox rows already `PUBLISHED` | Postgres row, plus the job in Valkey | **Not recovered.** Nothing compares `PUBLISHED` rows with Redis. Such a row stays `PUBLISHED`, but its job is gone |
| Reminders and notification rules (`scheduled_notifications`) | Postgres rows, plus a delayed `notifications.dispatch` job | **Recovered.** `notifications.reap` runs every minute. It re-enqueues every `SCHEDULED` row that is due, and resets rows stuck in `PROCESSING` that never attempted a send (`NotificationDispatchService.reapAndRequeue`) |
| `reminders.schedule` for a new appointment | Outbox row, then a job | Lost if it was published just before the failover. The appointment then gets **no reminder rows at all**. Its consumer (`ReminderSchedulerService.scheduleFor`) is idempotent, so republishing it is safe |
| Workflow steps with `delayMinutes` (up to 43 200 min, i.e. 30 days) | **Only a delayed BullMQ job** (`wf-action-<runId>-<index>`). No Postgres row records the due time | **Lost for good.** The run stays `RUNNING`, and no sweep finds it |
| Cron-style schedules (`ScheduleRegistrarService`) | BullMQ repeatables | **Recovered.** The worker registers them again when it boots |

**Duplicate protection when a job is republished:**
- `notifications.dispatch` is protected by a database claim (`SCHEDULED` → `PROCESSING`) plus the `send_attempted` guard.
- Outbox publishes use `jobId = dedupe_key`. BullMQ ignores an add whose jobId already exists in any state. But completed jobs are kept for only 1 h or 1 000 per queue (`removeOnComplete`). After that a republish **runs the job again**, so blind republishing is only safe for consumers that are idempotent.

## 2. Procedure (staging)

Before you start:
- Staging is up (`staging-power.sh start`).
- The worker is healthy.
- You have the psql break-glass task and `redis-cli` access ready, as in `db-access.md`.

1. **Generate load:**
   - book appointments through the API (each one writes a `reminders.schedule` outbox row);
   - trigger a workflow that has a step with `delayMinutes` of at least 10.

   Keep the load running for 5 minutes before step 2.

2. **Fail over (staging only).** Note the UTC time as `T0`.
   ```bash
   aws elasticache test-failover --replication-group-id <staging replication group> --node-group-id 0001
   aws elasticache describe-events --source-type replication-group --source-identifier <staging replication group> --duration 30
   ```

3. **Keep the load running** for 5 more minutes, then stop it.

4. **List the outbox rows published around the failover** (read-only):
   ```sql
   SELECT queue, job_name, dedupe_key, published_at
   FROM outbox_jobs
   WHERE status = 'PUBLISHED'
     AND published_at BETWEEN :'t0'::timestamptz - interval '2 minutes'
                          AND :'t0'::timestamptz + interval '2 minutes'
   ORDER BY published_at;
   ```

5. **Check each row's job still exists**, **within 1 h of `T0`**, before `removeOnComplete` trims completed jobs:
   ```bash
   # The key is bull:<queue>:<dedupe_key>.
   # With QUEUE_ENV_PREFIX set it is bull:<prefix>:<queue>:<dedupe_key>.
   redis-cli --tls -h <staging primary endpoint> -a "$REDIS_AUTH" EXISTS "bull:<queue>:<dedupe_key>"
   ```
   A `0` within the hour means the job was lost.

6. **Check the reminders recovered.** Every appointment booked in the window must have its `scheduled_notifications` rows:
   ```sql
   SELECT a.id
   FROM appointments a
   LEFT JOIN scheduled_notifications n ON n."appointmentId" = a.id
   WHERE a.created_at BETWEEN :'t0'::timestamptz - interval '2 minutes'
                          AND :'t0'::timestamptz + interval '2 minutes'
   GROUP BY a.id
   HAVING count(n.id) = 0;
   ```
   (`"appointmentId"` is TypeORM's join column for `ScheduledNotification.appointment`.) An appointment with no rows is a lost `reminders.schedule` job, but only if the clinic has reminder rules turned on.

7. **Check delayed workflow steps.** For each run started before `T0`: is `wf-action-<runId>-<index>` still in the delayed set?
   ```bash
   redis-cli ... ZSCORE "bull:workflow:delayed" "wf-action-<runId>-<index>"
   ```

8. **Record the results** in `dr-drill-record.md`:
   - the failover duration;
   - the count of lost jobs, by `job_name`;
   - whether any delayed workflow step was lost.

## 3. What to build, depending on the result

| Result | Action |
|---|---|
| Nothing lost | Record it. Run the production drill (P1-8) to confirm |
| Lost jobs, all of idempotent kinds (`reminders.schedule`, `notifications.dispatch`) | Build a re-drive command. It republishes `PUBLISHED` rows from a time window with the same `jobId`, **for an allow-list of idempotent job names only**, and is run by hand within 1 h of a failover |
| Lost jobs of kinds that are not idempotent (sends, payments, webhooks) | No blind re-drive. Each kind needs its own idempotency check first (provider message ids, `dedupe_key` on the send) |
| A delayed workflow step lost | Store the step's due time in Postgres and add a sweep, like `scheduled_notifications`. This is an app change with its own plan |

**Never:**
- republish every `PUBLISHED` row;
- run `FLUSHALL`;
- restore a Valkey snapshot over a live cluster.

The last two lose every job queued since the snapshot.
