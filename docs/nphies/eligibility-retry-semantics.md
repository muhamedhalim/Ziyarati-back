# Eligibility: retry semantics, response handling and the manual note

Spec 020 · Phase 3 close-out · 2026-11-29 · code baseline `70d308fe` plus the uncommitted Phase 3 work and the F-P3-07 scheduler.

This file states what the code does today, with the code that does it and the test that proves it. Where something is
**not** done today it says so. Nothing here describes NPHIES behaviour: V2.7 does not state a retry limit, a resend age,
or whether a payer may answer eligibility late (OQ-PLN-09, OQ-PLN-11, MISS-04). Every number below is configuration.

## 1. Words

| Term | Meaning here |
|---|---|
| **Attempt** | One successful claim of the message, `READY` or `OUTCOME_UNKNOWN` → `SENDING` (`claimForSending`). It increments `attempt_count` before any byte is sent. |
| **Initial attempt** | Attempt 1. `attempt_count` is 0 while the message is `READY`. |
| **Retry** (resend) | Any attempt after the first. It is an **exact resend** of the same stored bytes, never a rebuilt message. |
| **Transmission** | One call of the gateway with the stored bytes. One attempt makes at most one transmission. |
| **Budget** | `NPHIES_RESEND_MAX` (default `3`; code `DEFAULT_RESEND_CONFIG.maxResends`). The number of retries allowed after the initial attempt. |

## 2. Count

```
transmissions allowed  =  1 initial attempt  +  maxResends retries      (default 1 + 3 = 4)
```

`resendsDone = attempt_count − 1` is computed after the claim of the current attempt. `decideAfterUnknown` answers
`RESEND` while `resendsDone < maxResends`, and for an eligibility message (not pollable, not status-checkable)
`STALLED` with reason `RESEND_BOUND_EXHAUSTED` as soon as it is not. So:

| Attempt | `resendsDone` | After an unknown outcome |
|---|---|---|
| 1 (initial) | 0 | `OUTCOME_UNKNOWN`, `next_attempt_at = sent + 30 s` |
| 2 (retry 1) | 1 | `OUTCOME_UNKNOWN`, `next_attempt_at = sent + 60 s` |
| 3 (retry 2) | 2 | `OUTCOME_UNKNOWN`, `next_attempt_at = sent + 120 s` |
| 4 (retry 3) | 3 | `STALLED` (`RESEND_BOUND_EXHAUSTED`), `next_attempt_at = NULL` |

With `NPHIES_RESEND_MAX=0` there is one transmission and the message is `STALLED` at once. The backoff is
`min(30 s · 2^(n−1), 15 min)` for the n-th retry (`resendDelayMs`); it is stored, it is a **lower bound** on when the next
attempt may be claimed, not a scheduled time.

A claim that never recorded a result (the process died after the claim) **still counts as an attempt**:
`recoverStuckSending` turns a `SENDING` row older than 10 minutes into `OUTCOME_UNKNOWN` without touching
`attempt_count`. The wire count can therefore be lower than the attempt count, never higher.

## 3. What stays identical on every attempt

The bytes are frozen once, in the same transaction that creates the message and its outbox job
(`createOutbound`): the encrypted `REQUEST` evidence row, `request_sha256`, `bundle_id` and `message_header_id`.

| Property | How it holds |
|---|---|
| Stable message identity | `Bundle.id` and `MessageHeader.id` are columns of the row and appear inside the stored bytes; a retry reads them back and never regenerates them. A re-check by staff is a **new** request with a new `Idempotency-Key`, a new `Bundle.id` and a new `MessageHeader.id`. |
| Identical payload bytes | `transmit()` sends `loadRequestBytes()`, the stored bytes, decrypted in memory. Proven by SHA-256 on every body that reached the gateway equal to `request_sha256` and to the stored bytes (not only by length). |
| No new message kind | An unknown outcome of an eligibility message never creates a poll, a status check or any other message. |
| Idempotent start | The `Bundle.id` derives from the tenant and the `Idempotency-Key`; the same key returns the same check and creates no second message. |

## 4. Who triggers the retries (the scheduled sweep, F-P3-07)

Attempt 1 is triggered by the outbox job written with the message (`nphies:tx:<messageId>:1`). Attempts 2…4 are
triggered by `NphiesMaintenanceService.sweep()`, which enqueues `nphies:tx:<messageId>:<attempt+1>:s<slot>` (a 5-minute
slot, so at most one enqueue per message per attempt per slot) for rows whose `next_attempt_at` has passed.

**Resolved 2026-11-29 (owner approval of F-P3-07).** The sweep is now scheduled.

| Piece | Where | What it does |
|---|---|---|
| Registration | `worker/schedule-registrar.service.ts` (`registerAll`) | `addRepeatable(QUEUE.NPHIES_MAINTENANCE, JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null }, '* * * * *')`: one BullMQ repeatable, every minute. The registrar is a provider of `WorkerModule` only; the API process (`AppModule`) never imports it. |
| Consumer | `worker/processors/nphies-maintenance.processor.ts` | `@Processor(nphies-maintenance, { concurrency: 1 })`, a provider of `WorkerModule` only. Authorises the SYSTEM job, then takes the Redis lock `lock:nphies-outcome-unknown-sweep` (TTL 50 s, renewed between rows). Lock held elsewhere: a counted no-op. |
| Sweep | `messaging/nphies-maintenance.service.ts` | Recovers a `SENDING` row stuck for 10 minutes, selects due rows (bounded: 100 per run), refuses a row whose budget is spent, asks the transmit guard per row, writes one outbox row per attempt and slot. Never builds a message. |
| Recheck | `messaging/nphies-transmit.service.ts` | Immediately before it claims, `transmit()` rereads the row: a stale or duplicate job for an `OUTCOME_UNKNOWN` message is `SKIPPED/NOT_DUE` while `next_attempt_at` is in the future or null, and `SKIPPED/RETRY_BUDGET_SPENT` when `attempt_count > maxResends`. The skips write nothing: no event, no attempt, no budget. |

**Cadence.** A resend happens at the first tick at or after the stored backoff. With a one-minute tick and the default
backoff, attempts 2, 3 and 4 start at about +60 s, +120 s and +240 s after the initial attempt (proved with a simulated
clock: sends at 0, 60, 120 and 240 s). The backoff is a lower bound; the tick adds at most one minute, and the outbound
queue adds its own latency.

**Idempotent registration.** BullMQ keys a repeatable by `{queue, name, pattern}`. Registering again (the same process,
a restart, a second replica, two replicas starting together) leaves one repeatable and one pending tick (Redis
integration test). `pruneStaleRepeatables` removes a schedule left under another pattern if the cron is ever changed.

**No overlap.** Inside one process `concurrency: 1`. Across worker instances the Redis lock (`SET NX PX`, compare and
delete on release). If an instance dies holding the lock, the lock expires after 50 s and the next tick runs; if a run
outlives its lock it stops at the next row (`lockLost`) and the next run continues. The lock is a convenience, not the
safety: the outbox key per attempt and slot and the compare-and-set `claimForSending` make a second run harmless.

**Budget spent without a result.** If the process dies during the last attempt, `recoverStuckSending` returns the row to
`OUTCOME_UNKNOWN` with `attempt_count = 1 + maxResends`. The sweep no longer enqueues it: `decideAfterUnknown` is asked,
and an eligibility message becomes `STALLED` (`RESEND_BOUND_EXHAUSTED`) without a fifth transmission. A kind with a
later poll or status step is left for that worker.

**Never consumed:** a held transmission (switch off, no gateway bound, no usable credential, entitlement off) records a
refusal event and keeps the state, the attempt count and the stored backoff. The sweep counts such a row as
`heldStillBlocked` and enqueues nothing.

**Observability.** Counts only, no identifiers: the sweep logs `{recoveredStuck, enqueued, heldStillBlocked,
credentialsWiped, stalledBudgetSpent}`; a failed job logs its error class only; Prometheus
`nphies_outcome_unknown_sweep_runs_total{result=completed|skipped_locked|lock_lost|failed}` and the worker heartbeat
`nphies.outcomeUnknownSweep`; the queue wrapper counts the job outcome as for every job.

**Not changed:** the retry policy, the transport, the guard, entitlements, RBAC and every role grant.

## 5. The final state, `STALLED`

`STALLED` has no outgoing transition (`TRANSITIONS.STALLED = []`). After it:

- `transmit()` answers `SKIPPED / NOT_CLAIMABLE`; the sweep never selects the row; no further transmission happens;
- the eligibility check stays `OUTCOME_UNKNOWN` (it is not `ERROR`, not `COMPLETE`), and `messageState` shows `STALLED`;
- the request and any response evidence stay as they were; nothing is deleted;
- staff can record a manual verification (§7), which does not change the status;
- a new check is the only way to ask again.

## 6. What a delivered answer does to the check

The message level and the check level are different. A message is `DELIVERED` when the payer's answer was understood
well enough to be final **for the transport**; the check is `COMPLETE` only when the answer is also final **for the
business**. The close-out suite (`eligibility-response.ledger.real-data.spec.ts`) records each of the 17 fixtures through
the real classifier, ledger and parser.

| Answer | Message | Check | `outcomeCode` | Retried? | Applied to the coverage? |
|---|---|---|---|---|---|
| `outcome=complete`, response code `ok` | `DELIVERED` | `COMPLETE` | `complete` | no | yes: `inforce` true → `ACTIVE`, false → `INACTIVE`, absent → unchanged; the check is linked either way |
| `outcome=error` (with or without OperationOutcome) | `DELIVERED` | `ERROR` | `error` | no | no |
| response code `transient-error` (`fatal-error` takes the same branch, untested) | `DELIVERED` | `ERROR` | the parsed outcome | no (T083 blocked) | no |
| HTTP 4xx with an OperationOutcome | `REJECTED` | `ERROR` | none | no | no |
| `outcome=queued` | `DELIVERED` | `OUTCOME_UNKNOWN` | `queued` | no | no |
| `outcome=partial` | `DELIVERED` | `OUTCOME_UNKNOWN` | `partial` | no | no, including any in-force flag or site code carried |
| `outcome` missing or not a FHIR code | `DELIVERED` | `OUTCOME_UNKNOWN` | none (**unknown-final**) | no | no |
| no `CoverageEligibilityResponse` in the Bundle; unknown `MessageHeader.response.code`; body not JSON | `OUTCOME_UNKNOWN` | `OUTCOME_UNKNOWN` | none | **yes**, §2 | no |
| no answer (timeout) | `OUTCOME_UNKNOWN` | `OUTCOME_UNKNOWN` | none | **yes**, §2 | no |

The four non-final rows are all `OUTCOME_UNKNOWN` for staff and are told apart by `messageState` and `outcomeCode`:
`DELIVERED/queued`, `DELIVERED/partial`, `DELIVERED/null` (unknown-final) and `OUTCOME_UNKNOWN|STALLED/null`. In the
first three the payer answered and the message is final, so there is **no** resend; staff re-check or record a manual
verification. The original response bytes are always kept (one encrypted `RESPONSE` evidence row, SHA-256 recorded) and
are never replaced. The parser keeps every unknown code raw (`unknownCodes`) and never reads the free-text
`diagnostics`.

## 7. The manual-verification note

Owner decision 2 of the close-out. Stored in the check's existing `flags` jsonb, under one reserved key:

- **Own namespace**: `flags.manualVerification` and nothing else. `MANUAL_VERIFICATION_FLAG` is the only key the service
  writes; the write is `jsonb_set(flags, '{manualVerification}', …)`, so every other key (the newborn and transfer flags
  of V2.7 §7.1.1, or any later system flag) is left byte for byte as it was.
- **Validated**: on write the reference is 1–120 printable characters with no control character or line break (DTO and
  service); on read the value is shown only when it is exactly `{ byUserId: uuid, at: ISO instant, reference }`. Anything
  else under the key is not a manual verification.
- **Cannot overwrite system flags**: a `flags` value that is not a JSON object matches no row, the request is refused
  (409) and nothing is rewritten.
- **Auditable**: every note writes an `audit_logs` row (`nphies.eligibility.manual_verification`, actor, branch, the
  reference after, and the previous note before). A second note replaces the visible one and keeps the first in the
  audit trail.
- **Never a result**: it changes no status, outcome, in-force flag or coverage. It is allowed after `ERROR`, after
  `OUTCOME_UNKNOWN` (including a `STALLED` message), and while the message is held or NPHIES is disabled; never for
  `COMPLETE` and never for a message still waiting to be sent.

**Future additive migration (not done).** If staff need to query or report manual verifications, add nullable columns to
`nphies_eligibility_checks` (`manual_verified_by_user_id uuid`, `manual_verified_at timestamptz`,
`manual_verification_reference varchar(120)`, with the same-tenant constraint on the user), backfill them from
`flags.manualVerification` where `readManualVerification` accepts it, switch `recordManualVerification` and `toView` to the
columns, and only then stop writing the key. It is additive and reversible; nothing outside `eligibility.service.ts` reads
the key today.
