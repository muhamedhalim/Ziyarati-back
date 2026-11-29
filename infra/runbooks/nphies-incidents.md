# NPHIES incident runbook (spec 020, T189, T190; research R-24, R-25)

This **extends** [`on-call.md`](on-call.md) (severity SEV1-SEV3, first 15 minutes, escalation, incident log) and replaces nothing.
Status: **written, reviewed by the owner: PENDING**. Production checklist item CHK015 reaches PASS only on an executed tabletop
(T219), never on this document. The alarms below are **definitions only: nothing is deployed to the production paging channel**
(T189 defines, the deploy is a separate owner-approved change).

NPHIES is off by default (`NPHIES_ENVIRONMENT=disabled`). Everything here applies once a clinic is activated.

## Containment controls (narrowest to widest; all audited; none deletes ledger rows)

| Level | Action | Who | Scope | Reversible |
|---|---|---|---|---|
| (a) | Revoke the credential: `POST /nphies/credentials/:id/revoke` (clinic, `nphies.settings.manage`) or `POST /platform/nphies/credentials/:id/revoke` (platform) | clinic admin or platform super-admin | one profile | upload and activate a new credential. Key and chain are wiped at once, no grace period |
| (b) | `POST /platform/nphies/provider-profiles/:id/production-disable` (reason code + evidence reference) | platform super-admin, one person is enough | one profile | a new enable request needs **two distinct approvers** again |
| (c) | Tenant feature flag or plan entitlement off | platform admin | one clinic | switch on again |
| (d) | `NPHIES_ENVIRONMENT=disabled` by deploy | operator | every clinic | redeploy |

A switch that is off leaves messages as they are: `READY` stays `READY`, `OUTCOME_UNKNOWN` stays so, no resend budget is spent and
no new message is created. Held messages go out with their **frozen bytes** when the switch is on again. **Never resubmit by hand.**

## Severities

| Condition | Severity |
|---|---|
| Certificate expires in under 30 days | SEV3 |
| Certificate expires in under 7 days | SEV2 |
| Certificate expired and production is enabled for the profile | SEV1 |
| I-1 NPHIES unreachable across profiles | SEV2 (SEV1 if more than 4 hours, planning value) |
| I-3 suspected key compromise, I-6 data reached the wrong clinic, I-8 PHI in logs | SEV1 |
| I-5 surge of `OUTCOME_UNKNOWN` | SEV2 |

The day thresholds are configuration (`NPHIES_CERT_WARN_SEV3_DAYS`, `NPHIES_CERT_WARN_SEV2_DAYS`, planning defaults 30 and 7)
and stay **unapproved until T017**.

## Alarm definitions (thresholds and channel; NOT deployed)

| Alarm | Signal | Planning threshold | Severity | Channel when deployed |
|---|---|---|---|---|
| `nphies-cert-expiry-sev3` / `-sev2` / `-sev1` | log filter on `[nphies-alert] NPHIES_CERT_EXPIRY severity=SEVn` (daily scan `nphies.cert.expiry-scan`) and gauge `nphies_certificate_days_to_expiry` | any line of that severity | as named | SEV1 and SEV2 to `zt-production-paging`, SEV3 to `zt-production-alerts` |
| `nphies-outcome-unknown-open` | `nphies_outcome_unknown_open` | above 10 for 15 minutes | SEV2 | paging |
| `nphies-stalled-open` | `nphies_stalled_open` | above 0 for 60 minutes | SEV3 | alerts |
| `nphies-quarantine-growth` | `nphies_quarantine_open` | above 5, or growing for 1 hour | SEV3 (SEV1 on I-6 evidence) | alerts |
| `nphies-poll-failing` | `nphies_poll_runs_total{result="ERROR"}` rate | 3 consecutive failed runs | SEV2 | paging |
| `nphies-transmission-disabled` | `nphies_transmission_disabled_total` increase | any increase while a clinic is meant to be live | SEV3 | alerts |
| `nphies-reconciliation-mismatch` | `nphies_reconciliation_mismatch_open{check}` | above 0 for 1 working day | SEV3 | alerts |
| `nphies-worker-heartbeat` | `worker_heartbeat_timestamp_seconds{worker="nphies.outcomeUnknownSweep"}` and `{worker="nphies.certExpiryScan"}` | sweep older than 5 minutes, scan older than 26 hours | SEV2 | paging |

All metrics are PHI-free: labels are closed sets (event, transport outcome, environment, poll result, mismatch check).
`[nphies-alert]` lines carry credential and profile ids and a day count only.

## Scenarios

| Id | Scenario | Detection | Containment | Recovery and verification |
|---|---|---|---|---|
| I-1 | NPHIES unreachable, or 5xx and timeouts across profiles | `nphies_exchange_latency_seconds`, `nphies_messages_total{transport_outcome="NO_RESPONSE"}`, growing `nphies_outcome_unknown_open` | bounded exact resends only (automatic). Optionally (b) or (c) | clinics are told by a status message. When NPHIES answers, the sweep drives `OUTCOME_UNKNOWN` through resend, focused poll, status check. Verify `nphies_outcome_unknown_open` returns to 0 and no `STALLED` remains without a note |
| I-2 | Egress path failure (KSA IP or proxy) | transmit errors with no HTTP status | **never** fall back to a non-whitelisted egress (XCI). Use (d) if the path cannot be restored | restore the whitelisted path, then verify one OBA/simulated message end to end |
| I-3 | Suspected certificate or key compromise | report, anomaly | (a) at once, for the affected profile; (b) if production traffic is in doubt | notify the HCP (holder per OQ-NET-04); request revocation from NPHIES (procedure UNKNOWN: OQ-NET-04, MISS-06; channel OQ-PLN-04); counsel/DPO when PHI exposure is possible (on-call escalation step 4); upload and activate a new credential; verify the new fingerprint prefix in the support diagnostics |
| I-4 | Certificate expiring or expired | `[nphies-alert] NPHIES_CERT_EXPIRY` | none until expired; if expired in production, messages are held (`NO_USABLE_CREDENTIAL`), nothing is lost | renewal by the HCP; upload (credential upload, PEM pair or PKCS#12) then activate; held messages go out. Verify the gauge shows more than 30 days |
| I-5 | Surge of `OUTCOME_UNKNOWN` or duplicate-detected responses | `nphies_outcome_unknown_open` | stop the line with (b) or (c). **Never resubmit by hand** | look for a regression (last deploy); confirm exact bytes are re-sent, not regenerated |
| I-6 | Cross-tenant mismatch or quarantine growth | `nphies_quarantine_open`, platform support diagnostics | SEV1 if data reached the wrong clinic. Nothing is applied automatically; quarantine changes no business state | resolve items through the clinic's quarantine view, or investigate with the support diagnostics. Counsel/DPO if PHI crossed a tenant |
| I-7 | Inbound validation failures after an NPHIES-side change | quarantine reasons `PROFILE_INVALID` | quarantine holds them | ask NPHIES; registry changes only through change control |
| I-8 | PHI in logs, metrics, evidence exports or support | review, report | counsel/DPO | scrubber fix with a regression test |

## Support diagnostics and evidence

- `GET /platform/support/clinics/:tenantId/nphies` (platform `super_admin` only in v1, OD-02): the three switch states, credential
  metadata and days to expiry, ledger counts by state, open `OUTCOME_UNKNOWN`/`STALLED`/`REJECTED` messages with coded reasons,
  poll runs, quarantine reason and age. No evidence, no payload, no identifiers. `platform_support` gets 403.
- Raw evidence for a dispute is read by the **clinic's own user** holding `nphies.evidence.read` (audited, never cached) and shared by the
  clinic. It is never attached to a ZiyaraTech ticket.

## Production enable and disable (Principle C)

- Enable is two steps by **two distinct platform users**: `production-enable` (request, with reason code and evidence references) then
  `production-enable/approve` by two different users. The requester can be one of the two, never the only one.
- It is refused unless the facility licence is verified and inside its validity dates, the profile is the production profile, and the
  running version (`APP_VERSION`) equals the certified version recorded in `NPHIES_CERTIFIED_VERSION`. With no certified version
  recorded it is always refused.
- Disable is one person, reason code and evidence required.

## Support tiers and responsibilities (R-25, by role; no personal names)

| Tier | Who | What |
|---|---|---|
| L0 | Clinic self-service | status in the UI, actionable sanitized errors, "check now" |
| L1 | ZiyaraTech Support | existing clinic tickets, using the support diagnostics |
| L2 | ZiyaraTech Engineering (on-call operator) | integration defects and incidents |
| L3 | External | NPHIES (gateway, PKI, IG; channel **PENDING** OQ-PLN-04); payers and TPAs; CHI onboarding (**PENDING**) |

R = does it, A = accountable, C = consulted, I = informed.

| Issue | Clinic (HCP) | ZT Support L1 | ZT Eng L2 | NPHIES | Payer/TPA |
|---|---|---|---|---|---|
| Technical rejection (OperationOutcome, profile validation) | I | R (triage) | A/R | C (if contract) | - |
| Adjudication outcome, denial reason, patient-share dispute | A/R | C (explains statuses) | - | - | R |
| Payer information request (CommunicationRequest) | A/R | C | - | - | R |
| Reconciliation mismatch | A/R | C | C (if a data defect) | C (OQ-PLN-05) | R |
| `OUTCOME_UNKNOWN` or `STALLED` items | I | R | A | C | - |
| Gateway outage | I (status message) | R (communication) | A | R | - |
| Certificate renewal or compromise | A/R (holder per OQ-NET-04) | C | R (revoke and upload support; incident) | R (PKI) | - |
| KSA IP whitelisting | per OQ-NET-03 | - | R | A | - |
| Activation smoke test and CHI e-mail | per OQ-ID-02 | C | R | A (CHI) | - |
| Cross-tenant or PHI incident | I | R | A (plus counsel/DPO) | - | - |

Rules: ZiyaraTech **does not contact a payer on a clinic's behalf** (the clinic owns its payer contracts). ZiyaraTech contacts NPHIES as
the vendor for gateway, IG and certification matters; the clinic contacts NPHIES for its HCP account. Only message ids and sanitized codes
are shared. A non-incident NPHIES ticket gets a first response by the next working day (planning default, owner to approve).

## Records still to fill (owner)

| Item | Status |
|---|---|
| Owner approval of the matrix above (T191) | **PENDING** (OQ-PLN-04, T017) |
| NPHIES support and CHI onboarding contacts in `on-call.md` (T191) | **PENDING** |
| Independent second engineer for production activation (T192, OD-03) | **PENDING** - name and date to be recorded here |
| Tabletop of I-1, I-3, I-4, I-6 (T219) | **NOT EXECUTED** |
