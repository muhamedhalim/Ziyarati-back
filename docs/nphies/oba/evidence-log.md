# NPHIES OBA evidence log

| | |
|---|---|
| Spec | 020, research R-23 |
| Tasks | T202 (this record), T206-T210, T212, T213 (rows are added here) |
| Rule | Synthetic data only. No secrets, no PHI, no certificate or key material, no national or member ids. Message ids are Bundle.id and MessageHeader.id GUIDs only |
| Rule | **No outcome is written here before NPHIES has returned it.** A row without an NPHIES-returned outcome is not a result |
| Status | **Empty of OBA results.** Nothing has been sent to NPHIES OBA. G-OBA is not open (T208 owner approval pending) |

## 1. Gate records

One row per gate action. Each is added only when the action has actually happened.

| Gate record | Task | Date | By | Result / link |
|---|---|---|---|---|
| Pre-OBA candidate tag and internal suites green at that tag | T206 | _not done_ | | |
| OBA configuration checklist (names only, no secret values) | T207 | _not done_ | | |
| Owner approval for OBA transmissions (names the scope) | T208 | _not done_ | | |
| Credential rotation rehearsal in OBA | T212 | _not done_ | | |
| Certified version tag and recertification rule (OQ-ID-03) | T213 | _not done_ | | |

## 2. Test-case runs

One row per executed official OBA test case (T209 connectivity test, then T210 cases per
`test-case-traceability.md`, which does not exist yet: T203 is blocked on MISS-05).

| Run | Date | Candidate tag | Test case (MISS-05 id) | Environment | Bundle.id | MessageHeader.id | Focal business identifier | `request_sha256` prefix | Correlation id | Outcome returned by NPHIES | Defect |
|---|---|---|---|---|---|---|---|---|---|---|---|
| _none_ | | | | | | | | | | | |

`Focal business identifier` is the claim, authorization or eligibility business identifier the clinic
generated, never a patient or member identifier.

## 3. Q39 dry run on the simulator (T202)

Purpose: prove the record-keeping loop works before any real OBA case exists. The dry-run rows below are
**simulator rows**, labelled `DRY-RUN`. They are not OBA results and never count toward T210.

Required walk-through (R-23, quickstart Q39), with the status of each step:

| Step | What must be recorded | Status |
|---|---|---|
| 1 | A synthetic failing case on the simulator, with test-case reference, message ids and sanitized issue codes | **Not executed.** See the note below |
| 2 | A defect-register row with triage class A | Not executed |
| 3 | A regression test that fails before the fix | Not executed |
| 4 | The fix reference (commit or PR) | Not executed |
| 5 | A retest on a new candidate tag with the internal suites green, with new message ids | Not executed |
| 6 | The defect closed only with that retest evidence | Not executed |

**Why it is not executed:** the end-to-end dry run needs a real synthetic defect found by the simulator, a
fix, and two candidate tags on the repository. Creating tags and a deliberately failing test changes the
shared working tree and the repository history, and no such change was authorised. T202 therefore stays
open until the owner approves the dry run (or provides the tag names to use). The templates in this file and
in `defect-register.md` are complete and ready for it.

## 4. Dry-run rows (to be filled when step 1-6 are executed)

| Run | Date | Candidate tag | Synthetic case | Environment | Bundle.id | MessageHeader.id | `request_sha256` prefix | Correlation id | Simulator outcome | Defect |
|---|---|---|---|---|---|---|---|---|---|---|
| DRY-RUN-1 | _pending_ | | | `simulated` | | | | | | |
| DRY-RUN-2 (retest) | _pending_ | | | `simulated` | | | | | | |
