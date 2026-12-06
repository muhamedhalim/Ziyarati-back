# Patient-portal scenario suite (spec 022, T080)

Run (needs Postgres and Valkey; the harness points Valkey at `ZT_E2E_REDIS_URL`, default `127.0.0.1:63790`):

```
npm run build && node test/setup-e2e-db.js
npx jest --config ./test/jest-e2e.json --runInBand --forceExit test/patient-portal
```

Local `.env` files with empty `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` need throwaway values exported first.
SMS uses the no-network `noop` provider; its test-only sink supplies the code.

| # | Scenario | Where proved |
|---|---|---|
| 1, 2 | Guest books; account created on first verify | `patient-portal.e2e-spec.ts` |
| 3 | Returning login, same account | e2e |
| 4 | Linking of previous bookings (incl. shared number) | `test/integration/patient-auth-flow.int-spec.ts`, `patient-identity.int-spec.ts` |
| 5, 6 | Family booking; IDOR | e2e; `patient-dependents.int-spec.ts` |
| 7 | Cancel | e2e |
| 8 | No double booking (incl. any doctor) | e2e |
| 9 | Rebook | e2e |
| 10, 11 | Review gating / one per visit | e2e; `patient-reviews.int-spec.ts` |
| T064 | Review-request link: own visit only, forwarded link cannot submit, one review | e2e; `review-request-link.spec.ts` |
| 12, 13 | Listing gate | e2e; `marketplace-listing.int-spec.ts` |
| 14, 15 | Recall consent and no duplicates | `test/integration/service-recalls.int-spec.ts` |
| 16 | Campaign visit → booking | e2e; `attribution.int-spec.ts` |
| 17 | No cross-clinic leak | e2e (staff of another clinic) |
| 18 | Staff auth unchanged | existing `auth-*` e2e suites, unchanged and green |
| — | Token confusion, CSRF, enumeration, SMS pumping, PII sweep | e2e (see `security-review.md`) |
