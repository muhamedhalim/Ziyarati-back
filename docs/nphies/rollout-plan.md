# NPHIES controlled rollout and rollback plan

| | |
|---|---|
| Spec | 020 (NPHIES integration), research R-20, Constitution Principle C |
| Tasks | T224 (rollout and rollback plan), T221 (rollback rehearsal record, section 6) |
| Status | **DRAFT for owner review.** Every number marked _planning value_ is unapproved. Reviewer: _not yet recorded_. Date: _not yet recorded_ |
| Related | [`infra/runbooks/nphies-incidents.md`](../../infra/runbooks/nphies-incidents.md) (containment, alarms), [`capacity.md`](capacity.md), [`regression-baseline.md`](regression-baseline.md), the per-facility records under `docs/nphies/facilities/` |

This plan describes how a first clinic goes live, how it is watched, and how it is switched off. It does
**not** deploy anything, change a secret or enable production. Production stays `NPHIES_ENVIRONMENT=disabled`
until the owner approves the evidence pack (T226). Activation of a facility is T233, recorded per facility.

## 1. Preconditions before any facility is switched on

All of these must have evidence in the production evidence pack (T226). None is assumed here.

| Precondition | Task |
|---|---|
| Vendor certification result recorded for the deployed tag | T214 |
| Security sign-off (threat model approved, per-PR reviews, pentest exit criteria) | T218 |
| Incident tabletop run, contacts and a named second engineer confirmed | T219 (T191, T192) |
| Restore drill including the NPHIES tables | T220 |
| Rollback rehearsed | T221 (section 6; a scratch rehearsal exists, see its limits) |
| Retention periods applied and legal clearance for hosting recorded | T222 |
| Production field-encryption attestation | T223 |
| Final regression at the certified tag, no regression against the baseline | T225 |
| Owner's dated production approval | T226 |

Then, per facility (never platform-wide), the FAC rows of `docs/nphies/facilities/<facility-id>.md` have
evidence: registration, training, payer contracts and code mapping, production certificate (fingerprint
only), KSA IP whitelisting and the CHI smoke-test approval (T227 to T232).

## 2. Rollout stages

The rollout is one facility at a time. The first facility is the **pilot**.

| Stage | What | Gate to the next stage |
|---|---|---|
| 0. Dark deploy | The certified tag is deployed with `NPHIES_ENVIRONMENT=disabled`. No clinic can transmit. Existing suites and health checks pass | The deployment is healthy and the regression is unchanged |
| 1. Pilot facility | The owner names one facility (small volume, a contact who answers quickly, a payer with a working contract). Production is enabled for that facility only, through the audited platform action with two distinct approvers (T233). The process switches to `production` only after stage 0 is confirmed healthy and the owner approves that change | The monitoring window (section 3) closes with no stop condition and the success criteria (section 4) hold |
| 2. Wave | The owner approves further facilities in small groups. Each one repeats the FAC rows and its own monitoring window | Each facility closes its window cleanly |
| 3. Steady state | Normal operations under the incident runbook. Recurrence rules (a new IG version, transaction type or transport) re-open the threat model and a targeted pentest | n/a |

The owner may pause at any stage. No stage is skipped, and no stage starts on a date this document
chooses. The pilot's start date is the owner's decision.

## 3. Monitoring the first live transactions (T235)

For the pilot facility, and for every later facility, the first live window is watched by a named person
(from the owner-confirmed on-call roster, T191) while the facility-level rollback is ready.

| Item | Planning value (unapproved) |
|---|---|
| Window length | The first 5 working days of live traffic, with an extra check by the named person at least twice per working day |
| First transactions | The first 10 transactions of each type are reviewed by hand against the ledger, the message events and the payer's answer. A transaction is not marked as accepted unless NPHIES returned it |

What is watched (all PHI-free; names from the incident runbook):

| Signal | Healthy | Stop condition (see section 5) |
|---|---|---|
| `nphies_outcome_unknown_open` | returns to 0 after each outage | above 10 for 15 minutes |
| `nphies_quarantine_open` | 0 | any quarantine whose cause is a possible cross-clinic match (I-6) |
| `nphies_stalled_open` | 0 | above 0 for 60 minutes |
| `nphies_poll_runs_total{result="ERROR"}` | none | 3 consecutive failed runs |
| `nphies_messages_total` by transport outcome | mostly delivered | a rising share of `NO_RESPONSE` or rejected without an explanation |
| `nphies_exchange_latency_seconds` | stable | sustained rise beyond the pilot's baseline, compared with `capacity.md` |
| `nphies_certificate_days_to_expiry` | more than 30 days | under 7 days, or expired |
| `nphies_reconciliation_mismatch_open{check}` | 0 | any mismatch open beyond one working day |
| `nphies_transmission_disabled_total` | 0 while meant to be live | any increase while live |
| Logs and alerts | no identifiers | any national id, member id or phone number in a log, metric label or alert (I-8) |

The alarms in the runbook are definitions. They are not deployed to a paging channel until a separate
owner-approved change. **Until they are deployed, the named person watches the metrics by hand**, and the
window must say so in the facility record.

## 4. Success criteria (a facility's window closes as successful)

All of the following, recorded in the facility record:

1. At least 10 live transactions of each type the facility uses have a recorded NPHIES outcome, and none
   was marked accepted without one.
2. No transaction is left in `OUTCOME_UNKNOWN` or `STALLED` without an explanatory note.
3. No quarantine is open, and no reconciliation mismatch is open.
4. No SEV1 or SEV2 incident was opened because of the facility's traffic.
5. No duplicate submission and no regenerated message exists (checked by `request_sha256` per message).
6. The clinic's staff completed the workflows without a support workaround (T234 training).
7. The window was closed by the named person and the owner (or the owner's delegate) with a date.

These counts and the length of the window are planning values until the owner approves them.

## 5. Stop criteria and the rollback ladder

**Stop** (switch the facility off at once) if any of these happens:

- a suspected cross-clinic data exposure, or an identifier in logs, metrics or alerts (I-6, I-8);
- a suspected key or certificate compromise (I-3);
- a duplicate submission, or a message regenerated rather than resent byte-identically;
- a transaction reported accepted that NPHIES did not accept;
- 3 consecutive poll failures with growing `OUTCOME_UNKNOWN`, or a surge of duplicate-detected responses (I-1, I-5);
- an expired certificate with production enabled (I-4);
- the owner or the named person decides to stop for any reason.

**Rollback ladder (narrowest first; all audited; none deletes ledger rows)**, from the incident runbook:

| Level | Action | Scope | Reversible by |
|---|---|---|---|
| (a) | Revoke the credential (clinic or platform route) | one profile | uploading and activating a new credential |
| (b) | `production-disable` on the facility's provider profile (reason code and evidence reference) | one facility | a new production-enable request with two distinct approvers |
| (c) | Tenant feature flag or plan entitlement off | one clinic | switching on again |
| (d) | `NPHIES_ENVIRONMENT=disabled` by deploy | every clinic | redeploy |

Rules:

- **The facility-level switch-off ((b) or (c)) is the first move**, and it is enough for a single-facility problem. Level (d) is for a
  platform-wide problem or an unreachable egress that cannot be restored.
- A switch that is off leaves messages as they are. `READY` stays `READY`, `OUTCOME_UNKNOWN` stays so, no
  resend budget is spent and no new message is created. Held messages go out with their frozen bytes when
  the switch is on again. **Never resubmit by hand.**
- Reverting the **migration** (down) is not a rollback step for a live facility. The down migrations drop
  the NPHIES tables, which hold the ledger. They are for scratch and recovery work only. A code rollback
  keeps the NPHIES migrations applied and redeploys the previous image, or, if that is not safe, uses level (d). Whether an older image
  tolerates the newer schema is **not verified**; check it against the migrations before the pilot.
- After a rollback, the facility returns only through a new owner approval and a fresh monitoring window.
- Every rollback writes an incident log entry (on-call procedure) and a note in the facility record.

## 6. Rollback rehearsal on a scratch stack (T221), 2026-11-30

**Scope of the rehearsal**: a disposable stack only. Nothing was sent to NPHIES, no AWS resource or secret
was touched, no production or OBA value was used, and no repository history was changed.

| Item | Value |
|---|---|
| Environment | A scratch copy of `src`, `scripts` and `test` with **no `.env`**; disposable `pgvector/pgvector:pg17` and `redis:7-alpine` containers on local ports; 253 migrations applied from empty; synthetic data only |
| Gateway | `SimulatedNphiesGateway` (no network) |
| Containers | Removed at the end of the rehearsal |

| # | Rehearsal step (quickstart Q28 and the R-20 rollback) | How it was run | Result |
|---|---|---|---|
| 1 | Switch off mid-flight: the branch flag off holds the message with no state change and no resend budget used, then sends once it is on again | `messaging-flow.real-data.spec.ts`, test "a profile whose branch flag is off holds the message …" | Pass |
| 2 | Switch off mid-flight: any of the switches holds the message, records the event and re-drives it when the switch is on | same spec, test "holds a message while a switch is off, records the event, and re-drives it when the switch is on" | Pass |
| 3 | Each switch (entitlement, feature grant, production flag, branch flag) blocks only its own tenant | same spec, test "each of the three switches blocks only the tenant it belongs to"; `transmit-guard.spec.ts` | Pass |
| 4 | `NPHIES_ENVIRONMENT=disabled` contacts nothing and refuses a transmit | `transmit-guard.spec.ts` ("refuses when NPHIES is disabled in the process"); `nphies-gateway.factory.spec.ts` ("is disabled by default and resolves nothing") | Pass |
| 5 | Ledger intact and items resume: outage then recovery sends identical bytes each time; a restored snapshot with `SENDING`, `OUTCOME_UNKNOWN` and `QUEUED` loses and regenerates nothing (Q26, Q27 at test level) | same spec, "recovery (T088)" | Pass |
| 6 | Production enable and disable are audited and need two distinct approvers | `production-enable.real-data.spec.ts` | Pass |
| 7 | Migration down and up: reverted the 19 migrations from `NphiesPermissions` forward one by one with `migrate.js revert`; checked; re-applied with `migrate.js run` | `psql` counts | Before: 28 `nphies_*` tables, 9 `nphies.*` permissions. After the reverts: **0 tables, 0 permissions**. After the re-apply: **28 tables, 9 permissions**. A second `run` found no pending migration |

Jest result for steps 1 to 6: 4 suites, 84 tests, 0 failed.

**What the rehearsal does not prove** (kept open, not claimed):

- It uses the simulator, so it says nothing about NPHIES behaviour.
- The flag toggle is rehearsed in tests that call the real transmit guard and the real database, not
  through a running API with a live clinic user. A full-stack toggle through the platform screen on a
  deployed scratch stack is not done.
- The migration down drops the NPHIES tables (their data is not kept). That is expected on a scratch
  stack and is why section 5 forbids it for a live facility. Data preservation across a code rollback is
  covered by leaving the migrations applied, which is not rehearsed here.
- `NPHIES_ENVIRONMENT=disabled` is rehearsed at the guard and factory level. A real deploy with the value
  changed (level (d)) is an operator action and was not run.
- The restore drill with the NPHIES tables on an owner-approved restore is a separate task (T220).

Task T221 acceptance is "the ledger is intact and items resume". Steps 1, 2, 5 meet it at the database
level on the scratch stack. T221 is marked done on that basis, with the limits above recorded.

## 7. Roles

| Role | Responsibility |
|---|---|
| Owner | Approves the plan, the pilot facility, each wave, the thresholds and the closure of each window |
| Named on-call person (T191, T192) | Watches the first window, decides a stop with the owner, performs the rollback |
| Second engineer (T192) | Reviews a rollback, covers the on-call person |
| Clinic contact | Reports problems from the clinic side; confirms the staff workflow |
| Platform admin | Performs the audited production enable, disable and flag changes |

Named people and the support contacts are not recorded here because they are not confirmed (T191, T192).

## 8. Review record

| Field | Value |
|---|---|
| Reviewed by | _pending_ |
| Date | _pending_ |
| Changes requested | _pending_ |
