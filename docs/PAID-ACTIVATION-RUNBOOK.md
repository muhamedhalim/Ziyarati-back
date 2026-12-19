# FREE → PAID activation runbook (SUB-01 … SUB-21)

> **Historical runbook (kept at this path because source code cites its "Open commercial settings" section).** The platform is locked to PAID ([TECHNICAL_DECISIONS.md TD-08](TECHNICAL_DECISIONS.md#td-08-platform-billing-locked-to-paid)).
> Treat the steps below as a record. Only the commercial-settings guidance still applies.

> **Superseded in part, 2026-12-04: the platform is now locked to PAID** (`LOCKED_BILLING_MODE`,
> `platform-billing.constants.ts`). From the build that carries the lock:
> - the effective billing mode is always PAID, whatever `system_settings['billing.mode']` holds;
> - `PUT /platform/billing/mode {free}` is refused with 409 (`billingModeLocked`), and so is
>   `BillingModeService.set(FREE)` for any in-process caller — **§12 Rollback no longer exists**;
> - the activation command (§9) always finds the platform already paid and refuses (409).
>
> Consequence: deploying that build onto a platform that never ran the activation locks, at once,
> every approved clinic with no usable subscription, no admin free-access grant and no running
> trial. If you want existing clinics to get a fresh trial window, run the activation (§9) on the
> PREVIOUS build first; otherwise run the readiness SQL (§5) to see who will be locked and cover
> them per clinic (free-access override, trial extension, or an assigned plan).

Subscription audit 2026-11-11, Phases 7–8 and the completion round. **Operator-run.**
Nothing in this document has been run against production by anyone but you: every command
below is prepared, not executed. Do not skip the staging rehearsal (§3).

Contents: 1 Why · 2 Prerequisites · 3 Staging rehearsal · 4 Deploy order · 5 Production
readiness SQL · 6 Storage ledger (backfill + reconcile) · 7 Worker, SES and trial-message
verification · 8 Announce · 9 Activation sequence · 10 Verify · 11 Monitoring checklist ·
12 Rollback · 13 Recovery procedures · 14 Environment variables and permissions · 15 Open
commercial settings · 16 What the command does not do.

---

## 1. Why there is a command

Production runs in FREE billing mode. Every clinic is approved with access that only exists
because enforcement is off: its automatic trial window (stamped at its first approval) is
long over, or it never had one. A bare `PUT /platform/billing/mode paid` would lock **every
existing clinic in the same second**, so that call is refused (`409`) until the activation
has run. The Super Admin console no longer offers a bare switch either: **Platform →
Subscriptions → Global Billing Mode → “Review paid activation”** shows the readiness
report, makes you confirm the exact clinic count, a recorded reason and the phrase
`ACTIVATE PAID`, and prompts for the MFA step-up.

`POST /platform/billing/paid-activation` does, in **one transaction, under a lock, exactly
once**:

1. gives every approved, active clinic that would otherwise be locked a fresh
   `[now, now + billing.trial_duration_days]` window (owner assumption A1: a full trial from
   activation day; earlier free usage is not billed). A window already running to a later
   date is restarted at `now` but **never shortened**;
2. clears each such clinic's old window-message rows (the ledger key has no window in it,
   so a leftover `WELCOME` row would swallow the new welcome);
3. turns `billing.trial_messages_enabled` on;
4. sets `billing.mode = paid`;
5. writes the stamp `system_settings.billing.paid_activated_at` and an audit row
   (`platform_admin.billing_mode.paid_activate`: reason, counts, actor);
6. re-checks that **no approved clinic would still be refused**, and rolls everything back
   if one would.

Left alone: clinics with a usable paid subscription, with an admin free-access grant, and
clinics not yet approved (pending, rejected, suspended — a pending clinic's window starts at
its approval, as always).

## 2. Prerequisites (all must be true)

| # | Check | How |
|---|---|---|
| 1 | Staging rehearsal done and signed off | §3 |
| 2 | Phases 1–8 + this round deployed with the platform still **FREE** | §4 |
| 3 | Migrations `1730176000000` (storage ledger) and `1730177000000` (discovery) applied | `docs/DEPLOYMENT.md` migrate step |
| 4 | Storage ledger backfilled and verified | §6 |
| 5 | An **active plan** exists and its price/limits are final | `GET /platform/billing/plans` — the command refuses (`422`) with none |
| 6 | `billing.trial_duration_days` is the intended 14 | `GET /platform/settings` |
| 7 | **Worker running in ECS and sending mail through SES** | §7 |
| 8 | Embedding/AI commercial settings decided or consciously deferred | §15 |
| 9 | Support is told the date; announcement sent | §8 |

## 3. Staging rehearsal (before anything touches production)

Use the on-demand staging stack (`infra/docs/STAGING-ON-DEMAND.md`) with a **masked** copy
of production data. Run the whole of §4–§12 there, in this order, and write down the
numbers:

1. Restore the masked snapshot; run the migrations (§4 step 1).
2. Run the readiness SQL (§5.1) and record `would_be_locked_now`.
3. Backfill and verify the storage ledger against the **staging bucket** (§6).
4. Call `GET …/paid-activation`; confirm `clinics.needingWindow` equals the SQL's figure.
5. Activate. Confirm `uncoveredAfter: 0`, the audit row, and the §10 SQL.
6. Pick three clinics: one windowless, one with a spent window, one paying. Log in as each
   owner: the first two see the trial banner and full access, the third is unchanged.
7. Move time: set a clinic's `trial_ends_at` to `now() + 6 days` (day 7 reminder due), then
   `+3 days`, `+1 day`, `-1 minute`; wait for the sweep (≤10 min) each time and confirm the
   in-app + e-mail message, then that after the end every operational route answers `403`
   and the lock screen shows “Subscribe now”.
8. Roll back to FREE (§12), confirm access returns, switch to PAID again with the plain
   switch, confirm the windows were **not** re-issued.
9. Confirm a locked clinic disappears from the public site within ~30 s and returns when it
   subscribes.

Do not continue to production if any step differs from the expected result.

## 4. Deploy order (platform stays FREE throughout — no clinic is affected)

1. **Migrations** (one-off task, per `docs/DEPLOYMENT.md`). They only add tables and indexes;
   nothing is backfilled and no data changes. The two new migrations here are empty tables.
2. **Worker first, then API**: the worker must run the new code before the API starts
   writing the new rows. Wait for the ECS rollout of each to reach `PRIMARY / COMPLETED`.
3. **Frontend** (lock screen, billing page, the guarded activation card).
4. Smoke test: `GET /subscriptions/access-state` as a clinic owner returns
   `state: "free_mode"`; the Super Admin card shows “Review paid activation”.

## 5. Production readiness SQL

Run with a **read-only database role**. Both scripts are a single `READ ONLY` transaction
that is rolled back, and return counts/configuration only.

### 5.1 Before the day — `scripts/verify-paid-activation-readiness.sql`

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-paid-activation-readiness.sql
```

| Section | Expected / how to read it |
|---|---|
| 1 Mode and settings | `billing.mode` absent or `free`; `trial_duration_days` = 14. A `paid` row means someone already flipped it. |
| 2 Clinics: window × subscription | The population. `window_spent + none` and `no_window + none` are the clinics that depend on the activation. |
| 3 Would be denied the instant mode = paid | **`would_be_locked_now` is the SUB-01 number — expect > 0 today.** It must equal the report's `clinics.needingWindow − needingWindowStillRunning`. `covered_by_running_window + covered_by_admin_grant + covered_by_subscription` must account for the rest. |
| 4 Plans and limits | At least one `is_active` plan; `NULL` limit = unlimited. Read off the lowest paid plan's limits (the trial-overage baseline). |
| 5 Resource price catalog | The unit prices behind trial-overage lines. Storage and embedding items may be absent by design — §15. |
| 6 Email + outbox health | `provider = 'ses'` rows `SENT` in the last 7 days. `provider = 'noop'` means mail is not leaving. `PENDING` outbox rows older than a few minutes mean the worker is not draining. |
| 7 Legacy trial ledger | Informational. |
| 8 Active admin grants | Informational; these clinics are untouched. |

### 5.2 Storage — `scripts/verify-storage-ledger.sql` (database side only; see §6 for the bucket)

| Section | Expected |
|---|---|
| 1 Tables | both present |
| 2 Coverage | `clinics_with_ledger` is 0 before the backfill, then ≥ the number of clinics that own files |
| 3 Running total vs rows | **zero rows**. A row = drift → `storage-ledger repair` |
| 4 Stale reservations | **zero rows** when the API has been idle 10 min → `storage-ledger sweep` |
| 5 Largest clinics | sanity check |
| 6 Clinics already above their limit | the list to talk to **before** PAID: a cap refuses new bytes only, it never deletes |

### 5.3 After the activation — `scripts/verify-paid-activation-post.sql` (see §10).

## 6. Storage ledger — backfill and S3 reconciliation (SUB-09)

The quota is judged on the bytes the **server** stored (table `tenant_storage_objects` and
the running total in `tenant_storage_usage`). Objects uploaded before the ledger existed are
brought in by an operator-run, resumable, idempotent backfill. **It is never run
automatically.** It writes only the two ledger tables and never touches an object.

Run every command as a one-off ECS task with the API task definition (same env, database
and bucket; the task role needs `s3:ListBucket` on the uploads bucket, and `s3:GetObject`
for `sweep`):

```bash
run() { aws ecs run-task --cluster zt-<env> --launch-type FARGATE --task-definition zt-<env>-api \
  --network-configuration "$(aws ecs describe-services --cluster zt-<env> --services zt-<env>-worker \
        --query 'services[0].networkConfiguration' --output json)" \
  --overrides "{\"containerOverrides\":[{\"name\":\"api\",\"command\":[\"node\",\"dist/src/storage-ledger.js\",$1]}]}"; }
aws logs tail /ziyaratech/<env>/api --since 10m --follow   # output is JSON, counts and keys only
```

1. **Dry-run the backfill** (writes nothing; prints what would be added per clinic):
   `run '"backfill"'` → check `newObjects`/`newBytes` against your expectation.
2. **Apply** (resumable: `--state-file` records the clinic and S3 page reached; if the task
   is interrupted, run the identical command again and it continues):
   `run '"backfill","--apply","--state-file=/tmp/ledger.state"'`
   (The state file lives in the task's ephemeral disk; for a long run, pass `--tenant <id>`
   per clinic instead, or re-run — idempotence means a repeat only skips what is known.)
3. **Verify against the bucket** (read-only; exit code 1 if anything differs):
   `run '"verify"'`
   Expected: `summary.discrepancies: 0` and `unknownBucketPrefixes: []`. Read each clinic's
   `missingInLedger` (in the bucket, not counted), `missingInBucket` (counted, no longer
   there), `sizeMismatch`, `aggregateDriftBytes`.
4. **Repair** a discrepancy (dry-run first): `run '"repair"'` then `run '"repair","--apply"'`.
   It adds missing objects, drops vanished ones, corrects sizes and re-derives the total.
5. **Sweep** reservations left by a crash: `run '"sweep"'` (default: older than 10 min).
6. Re-run §5.2. Then schedule `verify` weekly during the first month (a Fargate scheduled
   task with the same command) and investigate any non-zero result.

Interpretation notes: only the *current* object versions are counted (non-current versions
and delete markers are retention internals, not something the clinic stored). Unknown
prefixes are objects nobody can be billed for or will ever delete — report to the platform
owner; the tool never deletes them. System-written objects (verification documents,
logos, report exports, invoice PDFs, inbound WhatsApp media) are **counted but never
refused**; clinic-initiated uploads (customer files, training files) are refused when they
would pass the plan's `max_storage_bytes`/`max_uploaded_files` or the platform ceiling
`uploads.tenant_quota_gb` (the ceiling applies only to a clinic with a plan quota).

## 7. Worker, SES and trial-message verification

The activation cannot see these; check them yourself.

**ECS worker health**
```bash
aws ecs describe-services --cluster zt-<env> --services zt-<env>-worker \
  --query 'services[0].{desired:desiredCount,running:runningCount,rollout:deployments[0].rolloutState}'
aws logs tail /ziyaratech/<env>/worker --since 15m | grep -E "TrialEngagement|sweep|outbox" | tail
```
Expect `running ≥ 1`, `rollout COMPLETED`, and a trial-engagement sweep line within the last
10 minutes (it runs every 10 min). §5.1 section 6: no old `PENDING` outbox rows.

**SES delivery** (worker task role: `ses:SendEmail`/`SendRawEmail`; env `SES_REGION`,
`EMAIL_FROM`, `SES_FEEDBACK_QUEUE_URL` for bounces)
- SES console: the identity is **verified** and the account is **out of the sandbox**
  (sandbox = only verified recipients receive mail).
- `SELECT status, provider, count(*) FROM email_logs WHERE created_at > now() - interval
  '24 hours' GROUP BY 1,2;` → `SENT` with `provider = 'ses'`.
- Send a real test: create a clinic owner you control, give it a fresh window, wait for the
  sweep, and confirm the WELCOME e-mail arrives. Check `email_logs` for the provider message
  id and that a bounce is reflected (the feedback consumer updates the row).

**Trial notification verification** — after a window is issued and the sweep ran:
`SELECT stage, status, in_app_status, email_status, due_at, sent_at, last_error FROM
trial_engagement_messages WHERE tenant_id = '<id>' ORDER BY due_at;` → `WELCOME` `SENT`
with `in_app_status = CREATED` and an e-mail status. The owner sees the in-app notification
(bell) and `/platform/subscriptions → Trials` lists each message with its provider result.

## 8. Announce (operator step, not automated, cannot be unsent)

Tell the clinics the activation date and that **every clinic gets 14 full days from that
day**, with the pricing page link. Channels per owner decision D4: e-mail + in-app only.
There is no bulk-announcement sender in the product; use your existing tooling. Nothing in
this repository sends announcements.

## 9. Activation sequence (off-peak; the command holds row locks for the length of one transaction — seconds at this scale)

**Preferred — the console:** Platform → Subscriptions → Global Billing Mode → *Review paid
activation*. Read the report; enter the reason; type `ACTIVATE PAID`; press **Activate**;
enter the authenticator code when asked. A `409` “count changed” clears the phrase and
reloads the report — read it again and confirm again. Nothing is changed by a refusal.

**Equivalent API calls** (super-admin only; the `POST` needs a fresh second-factor code,
`MfaStepUpGuard`, sent as header `x-mfa-code`):

```bash
# 1. Read the report (read-only; repeat as often as you like)
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v1/platform/billing/paid-activation
```
Check: `mode: "free"`, `activation: null`, `activePlans ≥ 1`, `trialDays: 14`,
`clinics.needingWindow` plausible against your clinic count, and `uncovered` =
`needingWindow − needingWindowStillRunning`.

```bash
# 2. Run it. expectedClinics must equal clinics.needingWindow from step 1.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "x-mfa-code: $CODE" -H 'Content-Type: application/json' \
  -d '{"reason":"Planned production switch to paid billing","confirm":"ACTIVATE PAID","expectedClinics":<N>}' \
  $API/api/v1/platform/billing/paid-activation
```
- `409` already activated, already paid, or `expectedClinics` stale — nothing changed;
- `422` no active plan, or a clinic would still be locked — nothing changed;
- `200` done; `uncoveredAfter` is `0`.

The mode switch is visible on every API replica at once (the access cache is invalidated and
the public-discovery lock list re-derives itself); the billing-mode and settings caches on
other replicas may lag up to 15 s / 30 s.

## 10. Verify (acceptance criterion 9)

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-paid-activation-post.sql
```

| Section | Expected |
|---|---|
| 1 Stamp, mode, switches | `{"mode":"paid"}`, stamp present, `trial_messages_enabled = true`, `trial_duration_days = 14` |
| 2 Audit row | exactly one `platform_admin.billing_mode.paid_activate`, `clinics_given_window` = the report's number |
| 3 Clinics with no way in | `locked_no_route = 0` on activation day (the report's `uncovered` is the authoritative version) |
| 4 Trial messages | within ~10 min a `WELCOME` per windowed clinic, `PENDING → SENT`; `DAY_7/10/13/ENDED` appear on their days; investigate any `FAILED` |
| 5 E-mail + outbox | `provider = 'ses'`; no outbox row older than a few minutes |
| 6 Discovery | `locked_clinics_hidden = 0` on activation day |
| 7 Orphan windows | 0 |

Also: `GET /subscriptions/access-state` as a real clinic owner → `state: "trial"`.

## 11. Monitoring checklist (first 14 days, then weekly)

- **Daily:** §10 SQL; API logs for `403 NO_ACTIVE_SUBSCRIPTION` (a spike in the first two
  weeks = a clinic was missed → read the report's `uncovered`).
- `trial_engagement_messages` rows `FAILED`; the outbox backlog; SES bounce/complaint rate.
- Day 7, 10, 13 reminders and the `ENDED` notice leaving on schedule (§7).
- Support tickets mentioning “locked” or “subscribe”.
- Storage: `storage-ledger verify` weekly; §5.2 section 3 and 4 stay empty.
- Day 15 onward: locks are expected — watch conversion (subscriptions created), payment
  failures and reconciliation queue (`/platform` payments ops).
- `LEDGER_RELEASE_FAILED / LEDGER_CONFIRM_FAILED / LEDGER_DELETE_FAILED` and
  `ORPHANED_OBJECT` log markers: each means the sweep/repair will be needed.
- `AI cost ledger write failed` and `embedding usage settlement failed` log lines.

## 12. Rollback (instant, non-destructive)

Console: Global Billing Mode → *Switch to Free mode* (confirmation). API:

```bash
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"mode":"free"}' $API/api/v1/platform/billing/mode
```

Everyone has access again; nothing is deleted. The windows keep running (they are only
consulted in paid mode) and the stamp stays, so switching to `paid` again later is allowed —
**but it does not re-extend any window**: a clinic whose 14 days ran out while you were in
FREE is locked on the way back. If you truly need a second activation run, delete the stamp
deliberately, with a written reason, then re-read the readiness report:

```sql
DELETE FROM system_settings WHERE key = 'billing.paid_activated_at';
```

## 13. Recovery procedures

| Situation | Action |
|---|---|
| Activation returned `409` stale count | Re-read the report, confirm again. Nothing changed. |
| Activation returned `422` “would still be locked” | Nothing changed. Run §5.1 section 3 to find the clinics (`uncovered`), fix their state (approve, grant access, or add a plan), retry. |
| Activation succeeded but clinics report being locked | Roll back to FREE (§12) first, then query `uncovered`; fix; re-enter PAID with the plain switch. |
| Welcome e-mails not arriving | §7: worker running? outbox draining? SES out of sandbox? Rows stuck `PENDING` clear themselves once the worker is up; the sweep sends the latest due message and records older ones as `CANCELLED` with a reason (nothing disappears silently). |
| A clinic got the wrong window | Super Admin → clinic subscription page → extend trial (audited), or SQL on `tenants.trial_started_at/trial_ends_at` with a written reason. |
| Storage ledger drift / `LEDGER_*` log markers | `storage-ledger sweep`, then `verify`, then `repair --apply` (§6). Uploads keep working meanwhile; the only risk is an under- or over-counted quota for the affected clinic. |
| A clinic is over its storage cap after backfill | It cannot upload more (clinic-initiated); nothing is deleted. Raise its limit via a tenant override or have it delete files. |
| Discovery shows a locked clinic / hides a paying one | The lock list re-derives every ~30 s of public traffic and on every access change, and a clinic's own page re-checks its real decision on each request. To force a re-derivation immediately: `DELETE FROM public_discovery_locked;` (it is a deny list — the next public request recomputes it from the real decision). |
| Embedding quota complaints | §15. Raise `max_ai_tokens` or grant credit; embeddings count against it. |
| Need to undo the migrations | `down()` drops the new tables only (`tenant_storage_*`, `public_discovery_locked`); no other data is touched. |

## 14. Environment variables and permissions

| Item | Where | Notes |
|---|---|---|
| `S3_BUCKET`, `S3_REGION`/`AWS_REGION`, `STORAGE_PROVIDER=s3` | API + worker + one-off tasks | already required; the storage CLI uses the same |
| `s3:ListBucket` on the uploads bucket | API task role (for the CLI one-off) | `verify` / `backfill` / `repair`. Not needed for normal operation |
| `s3:GetObject` | API task role | `sweep` (HEAD) and normal reads |
| `s3:DeleteObjectVersion`, `s3:ListBucketVersions` | **worker** role only | unchanged (purge) |
| `SES_REGION`, `EMAIL_FROM`, `SES_CONFIGURATION_SET`, `SES_FEEDBACK_QUEUE_URL` | worker | trial messages and bounces |
| `ACCESS_DECISION_CACHE_TTL_MS` (default 5000) | API | bounds how fast a lock/unlock is felt |
| `billing.trial_duration_days`, `billing.trial_messages_enabled` | `system_settings` | the activation turns messaging on |
| `uploads.tenant_quota_gb` (default 5), `uploads.max_file_size_mb` | `system_settings` | platform ceiling; applies only to clinics with a plan quota |
| Database role for the SQL checks | operator | read-only |

No new secrets and no new infrastructure.

## 15. Open commercial settings (decisions only the owner can make — not invented here)

- **Embedding tokens** are metered against each clinic's monthly `max_ai_tokens` (same counter
  as chat; `src/modules/ai/providers/embedding-usage.ts` records the policy): indexing is
  reserved atomically and refused at the cap; queries/memory are metered after the fact.
  The commercial questions that remain are *configuration*, not code: (a) is 1 embedding
  token worth 1 chat token against the allowance, or should embeddings get their own
  allowance/weight; (b) if embeddings should be sold as an add-on, a catalog price must be
  added to `resource_price_catalog` (none exists, so none is charged). Until then a clinic
  buys more `AI_TOKENS` capacity as usual.
- **Storage add-on pricing**: storage is now measurable per clinic, so it can be sold; the
  sellable-resource registry still lists it as not for sale and no catalog price exists.
  Decide the price (and the plan limits `max_storage_bytes`/`max_uploaded_files`) before
  enabling it. Trial-overage lines never include storage until a price exists.
- **Plan limits**: every plan's `NULL` limits mean unlimited — confirm that is intended for
  the plan clinics will buy.

## 16. What the command does not do

- It does not send the announcement, check the worker or SES, or rehearse on staging — yours.
- It does not touch subscriptions, invoices or usage rows, and does not delete anything.
- A suspended clinic that was previously approved gets no window; on re-approval it has none
  (re-approval does not restart a trial). Grant it access or extend its trial from the
  console after re-approving.
- A clinic that subscribes in the same instant the activation runs may receive a window that
  shadows its paid plan for at most 14 days.
- Privacy (data-subject) requests stay available to a locked clinic's **owner only** —
  `docs/PRIVACY-REQUESTS-LOCK-POLICY.md`.
