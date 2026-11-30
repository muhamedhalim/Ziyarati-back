# NPHIES OBA defect register

| | |
|---|---|
| Spec | 020, research R-23 |
| Tasks | T202 (this template), T211 (the loop) |
| Rule | Synthetic data only. No secrets, no PHI. A GitHub issue may link to a row but is never the only record |
| Status | **No defects.** No OBA case has been executed |

## Fields

Each defect is one row. Id format `OBA-D-NNN`.

| Field | Meaning |
|---|---|
| Id | `OBA-D-NNN` |
| Opened | Date opened |
| Candidate | The certification candidate (git tag) the defect was found on |
| Test case | The MISS-05 test-case id, and environment `oba` |
| Messages | Bundle.id, MessageHeader.id, focal business identifier, `request_sha256` prefix, correlation id |
| Expected vs observed | Outcome expected and outcome observed, with sanitized issue codes (no free text from NPHIES that could carry identifiers) |
| Class | A, B, C or D (below) |
| Severity | `CERT-BLOCKING` or `NON-BLOCKING` |
| Owner | Who fixes or answers |
| Fix | PR or commit |
| Regression test | Path of the test that reproduces it |
| Retest | Date, new candidate tag, new message ids, result |
| Status | One of the lifecycle states |

## Triage classes

| Class | Meaning | Handling |
|---|---|---|
| A | Our defect | Fixed in code with a regression test that fails before the fix |
| B | NPHIES clarification | A question citing section, page and table, logged in `nphies-evidence-register.md`. The contract registry changes only after the written answer |
| C | Test-data issue | Fixture fix, keeping the synthetic-only rule |
| D | Environment or connectivity (egress, certificate, OBA availability) | Handled by operations (R-24) |

## Lifecycle

`OPEN` then `TRIAGED` then one of `FIX_IN_PROGRESS`, `WAITING_NPHIES`, `DATA_FIX`, then
`READY_FOR_RETEST`, `RETEST_PASSED`, `CLOSED`. `RETEST_FAILED` returns the defect to `TRIAGED`.
Triage happens within one working day (planning default; owner to confirm).

## Rules

1. A class A fix needs a regression test that reproduces the failure on the simulator (a scenario or a
   golden fixture) and fails before the fix.
2. A retest runs only on a new candidate tag with every internal suite green (OBA-CHK019).
3. A retest covers the failed test case plus every test case touching the changed module. This is a planning
   rule until OQ-ID-03 defines the recertification scope.
4. A retest never resends an accepted transaction and never resolves `OUTCOME_UNKNOWN` by resubmitting. That
   state is resolved by poll or status check first (R-08). New transaction ids are used only when the previous
   attempt is terminal.
5. No defect closes without retest evidence.
6. After the final passing run, that tag is the certified version (OBA-CHK021). Later changes follow the
   recertification rule (production CHK008, OQ-ID-03).
7. At OBA exit there are zero open `CERT-BLOCKING` defects, and each closed defect has a fix reference, a
   regression test and retest evidence.

## Register

| Id | Opened | Candidate | Test case | Messages | Expected vs observed | Class | Severity | Owner | Fix | Regression test | Retest | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| _none_ | | | | | | | | | | | | |
