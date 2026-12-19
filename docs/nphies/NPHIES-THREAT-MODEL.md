# NPHIES boundary: STRIDE threat model and per-PR secure-review checklist

| | |
|---|---|
| Spec | 020 (NPHIES integration), research R-26 S1 and S2 |
| Tasks | T200 (threat model), T201 (checklist) |
| Status | **DRAFT for owner approval.** Approval is a gate of G-OBA (T208). Approver: _not yet recorded_. Date: _not yet recorded_ |
| Scope | The NPHIES boundary of `Ziyarati-back/src/modules/nphies/` and the tenant and platform routes it exposes. Simulator and synthetic data only. No NPHIES OBA or production endpoint is ever a test target |
| Companion | T199 `test/security/nphies-phi-leak.spec.ts`, T198 `test/nphies-tenant-isolation.e2e-spec.ts` |

Every threat below names a control that exists in the code today and a test that exercises it. A row whose
control is not yet built, or whose test does not exist yet, says so in the **Gap** column. Nothing here is
a claim that NPHIES, OBA or production has been tested.

## 1. Assets

| Id | Asset | Why it matters |
|---|---|---|
| A1 | Provider (HCP) private keys and certificate chains | They authenticate the clinic to NPHIES. A leaked key lets a third party submit claims as the clinic |
| A2 | Exchange evidence (request and response bodies) | Holds member ids, national ids and clinical codes |
| A3 | Member ids, national ids, phone numbers, dates of birth | Personal and health data of patients |
| A4 | Claim, authorization and settlement data | Financial integrity: amounts, outcomes, reconciliation |
| A5 | Provider profile, licence and enablement switches | A wrong licence or an early production switch sends real traffic under the wrong identity |
| A6 | Tenant and branch boundary | One clinic must never read or change another clinic's records |

## 2. Entry points

| Id | Entry point | Trust level |
|---|---|---|
| E1 | Tenant REST routes under `/api/v1/nphies/*` | Authenticated clinic users, permission scoped |
| E2 | Platform routes under `/api/v1/platform/nphies/*` (licence verify and change, production enable and disable, credential revoke) | Platform staff only |
| E3 | Credential upload: PEM and PKCS#12 parsing | Untrusted file from an authenticated user |
| E4 | Inbound poll and process-message responses | **Untrusted** payloads from the network |
| E5 | Background workers: transmit, poll, maintenance sweep | Internal; reads job payloads |
| E6 | Support diagnostics and the evidence endpoint | Authenticated; returns stored evidence |
| E7 | Egress path to NPHIES | Network |
| E8 | Logs, metrics, alerts | Operators and monitoring vendors |

## 3. Threats (STRIDE)

Legend: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of
privilege.

| Id | Cat | Threat | Assets, entry | Control | Test | Gap |
|---|---|---|---|---|---|---|
| TM-01 | S | A message is sent under the wrong environment's identity (an OBA credential in production or the reverse) | A1, A5, E5 | `decideTransmit` refuses an environment mismatch before connecting; `decideObaPersistence` refuses production-tagged records in `oba` (`transport/transmit-guard.ts`) | `transport/transmit-guard.spec.ts` | none |
| TM-02 | S | A caller supplies another clinic's `tenantId` in a body | A6, E1 | Tenant comes from `TenantContextService` only; DTOs reject server-owned fields | `test/nphies-*-http.e2e-spec.ts` (400 on tenant, environment, status) | none |
| TM-03 | S | A forged inbound response is accepted as an answer | A4, E4 | Inbound is matched against the stored outbound message header; unmatched content is quarantined, never applied | `messaging/poll-inbound.real-data.spec.ts`; T198 quarantine case | none |
| TM-04 | T | A resend alters the payload bytes of an accepted message | A4, E5 | The ledger freezes the request bytes and `request_sha256`; a resend sends identical bytes | `messaging/nphies-ledger-schema.real-data.spec.ts`; `claims/nphies-immutability.real-data.spec.ts` | none |
| TM-05 | T | Mass assignment of `production_enabled`, status or credential state through the tenant API | A5, E1 | Fields are not writable on the tenant DTOs; the licence is locked once registered | `config/provider-profile.licence.spec.ts`; T198 licence case | none |
| TM-06 | T | Malicious inbound FHIR (oversized, deeply nested, wrong types) corrupts state | A4, E4 | Structural and profile validation before any field drives state (`fhir/validators/inbound.validator.ts`); an invalid message is quarantined | `fhir/validators/validators.spec.ts` | Profile-level rules wait for MISS-01 (T205) |
| TM-07 | R | A production enable or licence change cannot be attributed | A5, E2 | Two distinct approvers for production enable; every change writes an audit event with the actor | `config/production-enable.real-data.spec.ts`; `config/provider-profile.licence.spec.ts` | none |
| TM-08 | R | A transmitted message cannot be reconstructed for a dispute | A2, A4 | Encrypted exchange evidence and a message event trail per message | `messaging/nphies-evidence-cipher.real-data.spec.ts` | none |
| TM-09 | I | Private key material appears in a response, log or job payload | A1, E3, E5, E8 | Keys are stored encrypted, decrypted in memory only for the call, and never returned; PKCS#12 errors do not echo content | `config/pkcs12-reader.spec.ts`; `config/credential.service.real-data.spec.ts` | Gitleaks rule for PKCS#12 and PEM (T092) is not yet landed |
| TM-10 | I | Patient identifiers leak into logs, metrics labels, job payloads, error responses or alerts | A3, E8 | PHI-free metric labels (`nphies_*`), sanitised error context, no payload in logs | T199 `test/security/nphies-phi-leak.spec.ts`; `messaging/messaging-flow.real-data.spec.ts` (T166 metrics) | none |
| TM-11 | I | Cross-tenant or cross-branch read of a claim, authorization, eligibility check, advice or evidence | A2, A3, A4, A6, E1, E6 | Every query is scoped by tenant; a foreign id is 404, never 403 and never 200 | T198 foreign-id case; `test/nphies-claim-http.e2e-spec.ts` | **Branch narrowing for branch-restricted roles is not applied to NPHIES reads** (MT-CHK007). See T198 |
| TM-12 | I | The evidence endpoint is cached by an intermediary or returned to a user without the permission | A2, E6 | Permission guard on the route; `Cache-Control: no-store` on the response (`messaging/evidence.controller.ts`); evidence is encrypted at rest | `messaging/nphies-evidence-cipher.real-data.spec.ts` | An assertion on the `no-store` header over HTTP is not yet a test |
| TM-13 | I | Fixtures or OBA data contain real national ids | A3 | Reserved synthetic identifier range and a fixture lint in CI; the `oba` process refuses non-synthetic identifiers | `fhir/__fixtures__/synthetic-identifiers.spec.ts` (T195); `transport/transmit-guard.spec.ts` (T196) | none |
| TM-14 | D | A clinic floods check-now or poll and exhausts the worker | E1, E5 | Per-clinic rate limit on manual poll (429); one poll lock per profile | `test/nphies-phase6-http.e2e-spec.ts` (429 case) | none |
| TM-15 | D | An unreachable or slow NPHIES exhausts the resend budget or blocks workers | E5, E7 | Bounded resend policy with an `OUTCOME_UNKNOWN` state resolved by poll, never by blind resubmission; HTTP timeout | `messaging/resend-policy.spec.ts`; `messaging/nphies-load.real-data.spec.ts` | none |
| TM-16 | D | An expired certificate silently stops all sending | A1, E5 | Expiry scan with SEV2 at 7 days and SEV1 when expired; the guard refuses an expired credential before connecting | `config/cert-expiry.service.spec.ts`; `transport/transmit-guard.spec.ts` | Alert delivery to the paging channel is out of scope until T189 is deployed |
| TM-17 | D | A malformed PKCS#12 upload exhausts CPU or memory | E3 | Size and format checks before parsing; errors are bounded | `config/pkcs12-reader.spec.ts` | none |
| TM-18 | E | A user without the permission calls a settings, payment or credential route | E1, E2 | `PermissionsGuard` with `nphies.*` slugs per the owner role matrix; platform routes are platform-only | `test/nphies-phase6-http.e2e-spec.ts` (403 cases); `rbac/rbac.constants.spec.ts` | Role-based Playwright run (T029) not closed |
| TM-19 | E | A tenant sends traffic while its switch is off (entitlement, feature grant, branch flag, production flag) | A5, E5 | The guard re-reads every switch at send time; a refusal consumes no resend budget | `transport/transmit-guard.spec.ts`; T198 switch case | none |
| TM-20 | E | A configuration value redirects egress to an internal address (SSRF) | E7 | The endpoint comes from process environment only; `http://` is refused in `production`; no tenant-supplied URL is ever fetched | `transport/https-nphies.gateway.spec.ts`; `transport/nphies-gateway.factory.spec.ts` | Network-level egress allow-list is infrastructure (T014 ADR, owner), not code |
| TM-21 | E | `simulated` gateway runs in production | E5 | Production boot fails with `simulated` | `transport/nphies-gateway.factory.spec.ts` | none |

## 4. Residual risks and open items

- Branch narrowing for branch-restricted roles on NPHIES reads (TM-11) is the largest open control gap. It is
  tracked in T198.
- Profile-level validation (TM-06) depends on NPHIES supplying the profile artefacts (MISS-01, MISS-02).
- The Gitleaks rule (TM-09, T092) and the paging-channel alerts (TM-16, T189) are not deployed.
- Network egress restriction (TM-20) is an infrastructure task owned by the owner (T013 and T014).
- The penetration test (R-26 S3) is a separate, owner-scheduled activity before G-PROD, against a
  non-production stack only.

## 5. Approval

| Field | Value |
|---|---|
| Approved by | _pending_ |
| Date | _pending_ |
| Version approved | _pending_ |

Re-open this model after a change to the NPHIES surface: a new transaction type, a new IG version or a new
transport.

---

## 6. Per-PR secure-review checklist for NPHIES changes (R-26 S2, T201)

Copy this block into the description of every pull request that touches `src/modules/nphies/`, the NPHIES
migrations, the NPHIES permission slugs or the NPHIES frontend, and tick each line. A line that does not
apply is marked `N/A` with the reason, never left blank.

```text
NPHIES secure-review checklist (docs/security/NPHIES-THREAT-MODEL.md §6)
- [ ] Tenant: the tenant id comes from TenantContextService only; no DTO accepts tenantId, environment, status or any server-owned field
- [ ] Isolation: every new query is scoped by tenant (and branch where the record has a branch); a foreign id returns 404
- [ ] Permissions: every new route has an explicit nphies.* permission; platform routes are platform-only
- [ ] Switches: anything that can transmit goes through the transmit guard; no new path opens a socket directly
- [ ] Environment: nothing mixes oba and production data, credentials or identifiers; synthetic range respected in fixtures
- [ ] Secrets: no key, certificate, passphrase or token in code, fixtures, logs, job payloads or error responses; Gitleaks clean (T092 rule once landed)
- [ ] PHI: no national id, member id, phone, name or date of birth in logs, metric labels, job payloads, alerts or error messages; T199 scan still green
- [ ] Inbound: untrusted payloads are validated before any field drives state; a mismatch is quarantined, not guessed
- [ ] Immutability: a sent message's bytes are never rebuilt; a resend is byte-identical
- [ ] Contract: every URL, code and extension comes from the contract registry (V2.7); no HTML IG 1.0.0 element
- [ ] Dependencies: no new runtime dependency, or the audit result is attached
- [ ] Tests: the new behaviour has a named test; the threat model rows touched are still accurate
- [ ] Threat model: if an entry point, asset or control changed, this document is updated in the same PR
```

### PR review record

Each merged NPHIES pull request is listed here with its link and the date the checklist was completed.
The list is empty because no NPHIES pull request has been merged through this process yet; this file was
created locally and nothing has been committed.

| PR | Date | Reviewer | Checklist complete |
|---|---|---|---|
| _none yet_ | | | |
