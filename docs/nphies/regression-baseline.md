# NPHIES regression baseline (task T022)

- **Date**: 2026-11-28
- **Code state**: `Ziyarati-back` at `bb96d876`, working tree clean (no NPHIES change made yet)
- **Purpose**: pre-change reference for the existing appointment, consultation, invoicing, payment,
  refund and Tap behaviour. Task T044 re-runs these suites after the Phase 1 migrations and compares.
- **Pre-existing failures**: none in these suites. Nothing was fixed or skipped.

## How it was run (isolated; no `.env`, no dev or production database)

1. A scratch copy of `src`, `scripts`, `test` and the build config (no `.env`; `node_modules` linked).
2. A disposable `pgvector/pgvector:pg17` container on port 55432, then `node dist/src/migrate.js run`
   (234 migrations applied).
3. A disposable `redis:7-alpine` container on port 63791 for the e2e suites.
4. Throwaway random JWT secrets generated per run and kept only in the shell environment. No real
   key or credential was used or stored.

Unit and real-data suites (`jest --runInBand`, rootDir `src`, `DATABASE_URL` = scratch database):

```
jest --runInBand --testPathPatterns 'modules/appointment/(appointment\.service|visit-checkout)' \
  'modules/consultation-sales/' \
  'modules/payments/(invoice\.service|invoice-collection|receivables\.real-data|invoice-void\.real-data|payment\.service\.spec|payment-status-sql\.real-data|collected-revenue\.real-data|refund\.service)' \
  'worker/processors/refunds\.processor' 'modules/payments/providers/tap/'
```

E2E suites (`jest --config ./test/jest-e2e.json --runInBand`, scratch Postgres and Redis):
`test/booking-payment.tap.e2e-spec.ts`, `test/payments-tenant-isolation.tap.e2e-spec.ts`,
`test/finance-isolation.e2e-spec.ts`.

A first e2e attempt failed at environment validation (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`
missing in the scratch shell). That was a harness gap, not a product failure; the rerun above it is
the recorded result.

## Totals

| Run | Suites | Tests passed | Failed | Skipped |
|---|---|---|---|---|
| Unit and real-data | 27 / 27 passed | 740 | 0 | 0 |
| E2E | 3 / 3 passed | 114 | 0 | 0 |
| **Total** | **30** | **854** | **0** | **0** |

## Per suite

| Area | Suite | Passed |
|---|---|---|
| Appointments | `appointment/appointment.service.spec.ts` | 142 |
| Appointments | `appointment/visit-checkout.service.spec.ts` | 30 |
| Appointments | `appointment/visit-checkout.permissions.spec.ts` | 6 |
| Appointments | `appointment/visit-checkout.real-data.spec.ts` | 44 |
| Consultations | `consultation-sales/sale-line-allocation.spec.ts` | 9 |
| Consultations | `consultation-sales/sale-lines.real-data.spec.ts` | 7 |
| Consultations | `consultation-sales/sale-lines.backfill.real-data.spec.ts` | 7 |
| Consultations | `consultation-sales/sales-figures.real-data.spec.ts` | 15 |
| Consultations | `consultation-sales/sales-ledger.real-data.spec.ts` | 10 |
| Consultations | `consultation-sales/backfill-consultation-sales.real-data.spec.ts` | 4 |
| Invoicing | `payments/invoice.service.spec.ts` | 10 |
| Invoicing | `payments/invoice-collection.spec.ts` | 31 |
| Invoicing | `payments/receivables.real-data.spec.ts` | 26 |
| Invoicing | `payments/invoice-void.real-data.spec.ts` | 15 |
| Cash and card | `payments/payment.service.spec.ts` | 87 |
| Cash and card | `payments/payment-status-sql.real-data.spec.ts` | 7 |
| Cash and card | `payments/collected-revenue.real-data.spec.ts` | 16 |
| Refunds | `payments/refund.service.spec.ts` | 21 |
| Refunds | `worker/processors/refunds.processor.spec.ts` | 2 |
| Tap | `providers/tap/tap-gateway.provider.spec.ts` | 88 |
| Tap | `providers/tap/tap-api.client.spec.ts` | 29 |
| Tap | `providers/tap/tap-report.parser.spec.ts` | 44 |
| Tap | `providers/tap/tap-redaction.spec.ts` | 8 |
| Tap | `providers/tap/tap-saved-method.spec.ts` | 13 |
| Tap | `providers/tap/tap-status.mapper.spec.ts` | 43 |
| Tap | `providers/tap/tap.types.spec.ts` | 17 |
| Tap | `providers/tap/tap-routing.spec.ts` | 9 |
| Tap e2e | `test/booking-payment.tap.e2e-spec.ts` | 51 |
| Tap e2e | `test/payments-tenant-isolation.tap.e2e-spec.ts` | 12 |
| Finance isolation e2e | `test/finance-isolation.e2e-spec.ts` | 51 |

## Note

`Ziyarati-back/docs/*` is git-ignored (`.gitignore` line 68), so this file is not tracked. The
evidence is this file on disk plus the counts above.

---

## T044 comparison (2026-11-28, after the Phase 1 migrations)

The T022 baseline above is unchanged. The same commands were run again from a fresh scratch copy against a scratch
database that had every Phase 1 migration applied (T028 to T039: permissions, reference data, provider profile,
credentials, tenant configuration, coverage, ledger, transactions, payment reconciliation, immutability).

| Run | Baseline (T022) | After Phase 1 (T044) | New failures |
|---|---|---|---|
| Unit and real-data suites | 27 / 27 passed, 740 tests | 27 / 27 passed, **746** tests | none |
| E2E suites | 3 / 3 passed, 114 tests | 3 / 3 passed, 114 tests | none |
| **Total** | 30 suites, 854 tests, 0 failed | 30 suites, **860** tests, 0 failed | **none** |

The only per-suite count differences are the six characterization tests added by task T023, which pin the
current insured-visit behaviour and pass on unchanged production code:

| Suite | Baseline | Now | Why |
|---|---|---|---|
| `payments/invoice-collection.spec.ts` | 31 | 35 | T023: 4 new tests |
| `appointment/visit-checkout.service.spec.ts` | 30 | 32 | T023: 2 new tests |

Every other suite has the identical test count and passes. No test was skipped, edited or deleted.

Also run after the Phase 1 migrations, because they touch the whole schema:

| Suite | Result |
|---|---|
| `test/integration/tenant-offboarding.int-spec.ts` | 10 / 10 passed (extended for the NPHIES tables and the regulatory hold) |
| `test/integration/demo-data-reset.int-spec.ts` | 1 / 1 passed (extended for the NPHIES tables) |
| `test/integration/subject-erasure.int-spec.ts` | 9 / 9 passed |
| `npm run migration:verify` (full chain from empty, with NPHIES down and up) | 207 passed, 0 failed |
