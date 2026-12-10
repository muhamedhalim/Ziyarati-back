# Finance scripts and release runbook

Financial Management (spec 018, `specs/018-financial-management/`). One section per
script or release step, in release-slice order. Every data-changing script is **dry run by
default**: it prints a report and changes nothing until you pass `--apply`. Run scripts
against a staging copy of production first, never against production directly, and never
against a development database you care about.

Common rules:

- Migrations run through the existing lock runner (`migration:run`), then
  `npm run migration:verify` on a scratch database.
- A script's report is reviewed by a person before `--apply`.
- `FINANCE_MIGRATION_FORCE_DOWN=true` is the only way a finance migration's `down()` will drop
  posted history. Leave it unset. A code rollback never needs it.

---

## Slice 1 — foundation (`FinanceFoundation1730185000000`)

What ships: the finance settings, the in-transaction audit trail (`finance_state_transitions`,
append-only) and the empty `financial_periods` table; the payment lists, refunds, transactions
and settlements become branch-scoped; invoices read by id become branch-scoped; the booking
currency is set by the server; and the Manager and Branch manager roles gain the permissions
below. **No new permission and no new screen.**

### Release gate (needs the owner of the product to confirm)

1. **OD-10 — role grants.** Confirm:
   - the **Manager** may read and manage payments, invoices and refunds, and mark a visit as paid
     (`payments.read|manage`, `invoices.read|manage`, `refunds.manage`,
     `appointments.payment.collect`);
   - the **Branch manager** may read their branch's invoices (`invoices.read`). Their
     `payments.read` follows in slice 2.

   `refunds.manage` is classed "critical" (it moves money out), so this is a deliberate widening
   for every existing clinic's Manager. If the answer is "no", remove the Manager grants from the
   migration and from `ROLE_PERMISSIONS[MANAGER]` before deploying.
2. The booking currency change (T6) is a behaviour change for callers that send `currency`:
   see "check-appointment-currency.sql" below.

### Deploy steps

1. Build, then run the migration through the lock runner. Verify on a scratch database first:

   ```sh
   npm run migration:verify
   ```

2. Run the read-only currency report (below) and review it.
3. Smoke test on staging (below).
4. Deploy. Production only on the owner's explicit go.

### Rollback

- Code rollback is safe: the new tables are simply unused.
- `migration:revert` drops only this migration's objects and **refuses** while a transition or a
  period row exists. The grants it added are removed again. At slice 1 no such rows exist, so
  the revert is clean.

### Staging smoke test

Sign in as each role and check `/app/payments`:

| Role | Expected |
|---|---|
| Owner | Everything works as before. |
| Manager | Payments, invoices, refunds and transactions load. Settlements do not (403). A refund can be issued. |
| Branch manager | Invoices load, limited to their branch. Payments, refunds, transactions and settlements are 403. |
| Receptionist | Unchanged: no access to payments or invoices; "mark as paid" still works. |

And as a branch-restricted user with `payments.read` (a custom role): only their branch's
payments, refunds and transactions are listed, settlements are empty, and another branch's
record by id is a 404.

### Gap carried into slice 2 — closed by T044 (see "Slice 2 — receivables" below)

`payments.read` also opens `GET /payment-links` (+ `/:id`, `/token/:token`) and
`GET /payments/merchant-account`. Payment links have no branch and the merchant account is
clinic-level, so a branch-restricted caller holding `payments.read` could still read them.
Slice 1 does not give any branch-restricted system role `payments.read`, so nothing leaks today.
Slice 2 closes it: both routes now hide the clinic-level data from branch-restricted callers
(payment links list empty, merchant account 404), and only then does the Branch manager gain
`payments.read` (`BranchManagerPaymentsRead1730185400000`).

---

## `scripts/check-appointment-currency.sql` (slice 1, read-only)

Lists appointments whose stored currency differs from their clinic's configured currency, and
clinics whose configured currency is not a supported two-decimal payment currency.

```sh
psql "$DATABASE_URL" -f scripts/check-appointment-currency.sql
```

- **Reads only.** It runs inside `BEGIN READ ONLY` and ends with `ROLLBACK`.
- **What the numbers mean.** Before this release a caller could choose the booking currency, so a
  SAR clinic may hold some appointments stored as another currency. The fix stops it happening
  again; it does **not** rewrite existing rows. Financial figures sum only the clinic's reporting
  currency and disclose the rest, so a large count for a clinic means its figures will show an
  "other currency" notice.
- **Second table.** A clinic whose configured currency is outside SAR, AED, QAR, EGP, USD, EUR
  and GBP will be refused new financial writes (422 `UNSUPPORTED_CURRENCY`). Fix its setting
  before the slice that introduces those writes.

After the release, the server logs `[booking-currency] deprecated client currency ignored` once
per booking that sent a different currency. Review that log for one release before the field
is rejected (task T133).

---

## Slice 2 — sales and collections (US1 + US5 receivables)

Deploy order (each step is safe to repeat):

1. **Migrations** through the lock runner, then `npm run migration:verify` against a scratch copy:
   `RefundCompletedAtInvoiceBalance1730185100000` (builds two indexes **CONCURRENTLY**, off-peak — a failed build leaves an INVALID index: `DROP INDEX` it and re-run), `ConsultationSaleLines1730185200000`, `FinanceAnalyticsPermission1730185300000`.
   The permission grant ships in the same release as the Financial tab.
2. **Deploy the code.** New refunds are stamped with `completed_at` and `invoice_effect`; new sales store their lines. Until the backfills run, a historic refund is dated by `created_at` (the same fallback the backfill writes).
3. **Backfill refund completion dates** (dry run first, review the fallback count):
   `npm run refunds:backfill-completed-at` then `-- --apply [--tenant <uuid>]`. Idempotent.
4. **Backfill sale lines** (dry run first, review the price-mismatch list):
   `npm run sales:backfill-lines` then `-- --apply [--tenant <uuid>]`. Idempotent.
5. **Rebuild stored daily/monthly reports** so history follows the new collected-revenue rule (a refund now counts in the period it completed).

**Release note (justified behaviour change).** Collected revenue is now *collections − refunds, a refund counting in the period it completed*. A refund in a later period than its payment moves a figure from the payment's period to the refund's; refunds inside their payment's period change nothing. Closed months never change.

**Rollback.** `down()` of each migration refuses once its data exists (override `FINANCE_MIGRATION_FORCE_DOWN=true`). The code rollback is safe without touching the schema: the new columns are nullable/defaulted.

### Slice 2 — receivables (US5: collect what is owed)

What ships: `invoices.balance_due` becomes a stored column kept by one function
(`syncInvoiceBalance`); the Invoices tab gains aging chips, a "Completed, not invoiced" view and
**Void invoice**; the Financial tab gains the receivables aging card and the receivables tile;
`GET /analytics/finance/receivables`, `GET /invoices/uninvoiced-visits` and
`POST /invoices/:id/void` are new; the Branch manager gains `payments.read`.

**The rule that changes.** `balance_due = max(total − credited − (paid − returned), 0)`. A refund
that completes while the invoice is **not** fully paid is a *return*: the money stays owed (Q2). A
refund that completes on a **fully paid** invoice is a *credit*: nothing reopens (default, OD-2).
A refund with no recorded effect (history) counts as a credit. Before this release every refund
reopened the balance.

#### Release gate (needs the owner of the product to confirm — not yet confirmed)

| Decision | Default in this build | If the answer is "no" |
|---|---|---|
| **OD-2** a refund on a fully paid invoice is a credit and reopens nothing | credit | change `refundInvoiceEffect` to classify every refund as RETURN, then run the re-derive below |
| **OD-3** an outstanding balance is written off only by voiding an invoice that has no captured payment | void only; no partial write-off | remove `POST /invoices/:id/void` and the UI action |
| **OD-7** the Financial tab belongs to the Analytics feature (`finance.analytics.read`) | gated by Analytics | change the entitlement mapping before deploy |
| **OD-10** the Branch manager reads their branch's payments (`payments.read`) | granted by `BranchManagerPaymentsRead1730185400000` | revert that migration, or remove the grant from `ROLE_PERMISSIONS` |

Do not deploy before these four are answered.

#### Deploy steps

1. **Migration** through the lock runner, then `npm run migration:verify` on a scratch database:
   `BranchManagerPaymentsRead1730185400000` (grants `payments.read` to the system `branch_manager`
   role only; `down()` removes only that grant). **Precondition:** the code in this release must
   already be live, because it is the code that scopes `GET /payment-links` and
   `GET /payments/merchant-account` for branch-restricted callers. Never run the migration ahead
   of the code.
2. **Deploy the code.** New refunds are stamped `completed_at` + `invoice_effect`; every balance
   write goes through `syncInvoiceBalance`.
3. **Re-derive stored balances** (dry run first; the report lists every invoice whose stored
   balance differs from the rule, with its old and new value):

   ```sh
   npm run invoices:rederive-balances                      # dry run, all clinics
   npm run invoices:rederive-balances -- --tenant <uuid>   # one clinic
   npm run invoices:rederive-balances -- --apply           # writes, one transaction per invoice
   ```

   `--apply` goes through `syncInvoiceBalance`, so it also repairs the invoice's collection
   status. It is idempotent. Review the dry-run report with the owner before `--apply`: invoices
   that were fully paid and later refunded now owe nothing (a credit) where they used to owe the refunded amount; invoices refunded before they were fully paid are unchanged.
4. **Rebuild stored daily/monthly reports** right after the deploy, so figures read from them
   follow the new rule: `npm run analytics:rebuild-reports`. Until it finishes, stored reports
   can disagree with the live Financial tab.
5. **Post-checks:** `verify-analytics-payment-integrity.sql`, and the currency report
   `scripts/check-appointment-currency.sql` (a clinic whose currency is unsupported cannot use the
   aging card).

#### Rollback

- Code rollback is safe: `balance_due` is a defaulted column and older code ignores it, but it
  would then be **stale** — run `npm run invoices:rederive-balances -- --reverse --apply` to
  write the pre-Q2 rule back (every refund reopens) before relying on the stored value.
- `migration:revert` of `BranchManagerPaymentsRead` removes only that grant.
- Voided invoices stay voided; there is no un-void.

#### Smoke test on staging

| Check | Expected |
|---|---|
| Invoices tab → aging chips | "0–30 days" … "Over 90 days" each filter the list; "All ages" clears |
| Invoices tab → "Completed, not invoiced" | visits that finished without an invoice, branch-scoped |
| Void on an unpaid invoice (Owner) | asks for a reason (3+ characters), shows the amount; the invoice becomes VOID with a zero balance |
| Void on a paid invoice | action not offered; direct API call is a 409 |
| Financial tab → receivables card | buckets add up to the total; insurance-covered and not-yet-invoiced shown beside, not inside |
| Branch manager | sees their branch's payments and receivables only; no online-payments card |

---

## Slice 3 — treasury (US4 + US7: where the money is)

What ships: `Treasury1730185500000` (accounts, an append-only movement ledger, matches,
adjustments, six permissions); every money event now also writes a treasury movement **in its
own transaction** — counter payments (cash → the branch cash box, card → the chosen / default bank),
refund completion (online refunds leave gateway clearing, counter refunds the receiving or named
account), online captures (the `treasury` outbox consumer → gateway clearing) and mirrored PAID
payouts (clearing → bank, with the fee as its own movement); the Treasury tab; `GET/PUT /finance/settings`;
the Financial tab's **net cash flow** tile becomes a figure.

**Go-live (Q4).** The migration sets `treasury_tracking_started_at = now()` for every clinic that
has none. Events before that instant write nothing and show "not tracked". Online money captured
earlier but not yet paid out is covered by the **clearing opening** (below), not by back-dated rows.

### Release gate (needs the owner of the product to confirm — not yet confirmed)

| Decision | Default in this build | If the answer is "no" |
|---|---|---|
| **OD-7** treasury belongs to the Payments feature (`@RequireFeature(PAYMENTS)`) | gated by Payments | change the feature on `TreasuryController` / `FinanceSettingsController` before deploy |
| **OD-11** the gateway-clearing opening is calculated by the system and posted only on Owner approval | proposal + approval | not applicable — approved 2026-11-18 |
| **OD-10** Manager reads / manages / proposes, the Owner approves and sets openings, the Branch manager reads their branch | as in the migration | edit the grants in `Treasury1730185500000` and `ROLE_PERMISSIONS` before deploy |

The **dry-run report below must be reviewed with the owner before any proposal is created.**

### Deploy steps

1. **Migration** through the lock runner, then `npm run migration:verify` on a scratch database.
   **Order matters:** deploy the code first — the migration only adds tables, columns and grants,
   but the code is what writes the movements and scopes the routes.
2. **Deploy the code.** From the migration's instant on, counter money, refunds, captures and payouts
   mirror into treasury.
3. **Review the clearing-opening report** (read-only; writes nothing):

   ```sh
   npm run treasury:propose-clearing-openings                    # dry run, every clinic
   npm run treasury:propose-clearing-openings -- --tenant <uuid>
   ```

   Per clinic and currency it prints the amount and the figures behind it:
   *captured before go-live − already paid out − refunded before go-live*. Check a sample against the
   gateway dashboard. A clinic with no online payments before go-live prints nothing (it starts at 0).
4. **Create the proposals** — only after the owner has reviewed the report:

   ```sh
   npm run treasury:propose-clearing-openings -- --apply [--tenant <uuid>]
   ```

   Each clinic gets a PROPOSED `CLEARING_OPENING` adjustment (system proposer: approving it is never a
   self-approval). **Nothing is posted until the Owner approves it** in Treasury → Adjustments. While one
   is pending the Treasury tab shows "Opening balance pending review" and month close (a later slice)
   will be refused `OPENING_PENDING`. A rejected proposal can be recalculated by an `treasury.opening.set`
   holder, once, before any month is closed.
5. **Owners enter opening balances** for each cash box and bank account (once each; refused after the
   first month close — use an adjustment then).
6. **Post-checks:** per account, the Treasury tab's balance equals the sum of its movements
   (`SELECT accountId, SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END) FROM treasury_movements GROUP BY 1`);
   the Financial tab's net cash flow equals the movements of the window excluding `TRANSFER` and `PAYOUT_RECEIVED`.

### Behaviour to expect

- A card / bank-transfer payment with no account named lands in a system **"Main bank account"**
  (created on first use and recorded as the clinic default). Owners can set another default in
  Finance settings.
- A refund of a pre-go-live payment still leaves its account (the cash box of the payment's branch for
  cash, the default bank for card), because the money leaves the clinic now.
- Payouts mirrored between this release and the expenses slice have their **fee movement** but no fee
  *expense* record yet; the expenses slice's catch-up script writes them (T078).
- **Known limitation (OD-9):** payouts the platform itself holds (INTERNAL settlement mode) are never
  marked paid by existing code, so that money stays in gateway clearing as "awaiting payout".
- The daily cash-close rule (a closed cash day pushes later cash events to the next date) ships with the
  cash-close slice; until then only the month lock applies.

### Rollback

- Code rollback is safe: the new tables are simply unused.
- `migration:revert` **refuses** once any account, movement or adjustment exists (the ledger cannot be
  re-derived). `FINANCE_MIGRATION_FORCE_DOWN=true` overrides it and destroys that history — never
  needed for a code rollback.

### Staging smoke test (S3 walkthrough)

| Check | Expected |
|---|---|
| Cash 250 at a branch | that branch's cash box +250 |
| Card 400 naming a bank account | that account +400; without naming one, "Main bank account" |
| Online capture 500, then its payout PAID (net 485, fee 15) | clearing 500 → 0, bank +485, a 15 fee movement |
| Transfer 1,000 cash → bank | total treasury and net cash flow unchanged; replaying it creates nothing |
| Counter refund 50 | leaves the cash box that received the payment |
| Adjustment proposed by one approver | not posted; approving your own while another approver exists is refused |
| Branch manager | sees only their branch's cash box and movements; no clearing, no reconciliation of clinic-level items |

## Slice 4 — expenses (US2: what the clinic spent)

Migration `Expenses1730185600000` (tables, column-guard trigger on `expenses`, append-only allocations
and payments, four permissions with their grants). Rollback refuses once any expense exists unless
`FINANCE_MIGRATION_FORCE_DOWN=true`.

**Release checks**
1. User confirms **OD-6** (a receptionist's "own branch" = branch membership) and **OD-10** (Manager grants).
2. Run the migration through the lock runner, then `npm run migration:verify` (163 checks on the scratch stack).
3. Worker: the daily job `platform.recurringExpenses` (02:20 UTC) must be registered; its heartbeat is
   `worker_heartbeat{worker="platform.recurringExpenses"}`. A rerun creates nothing (source key per rule-period).
4. Set the receptionist limit (`PUT /finance/settings`, Owner). Default 0: receptionists cannot create expenses.

### `npm run payout-fee-expenses:backfill`

Creates the "payment processing fees" system expense for payouts mirrored since treasury go-live that have the
fee treasury movement but no expense. **Dry run by default**; `--apply` writes; `--tenant <uuid>` narrows it.
Idempotent (key `payout:{settlement}:fee`); the expense payment links to the existing fee movement, so no
treasury row is added. Review the dry-run list, then `--apply`, then run it again: it must report 0.

## Slice 5 — daily cash close (no script)

**What ships:** migration `1730185700000-CashClose` (tables `cash_closings`, `cash_closing_submissions`, the FK
`treasury_adjustments.cashClosingId`, permission `cash_close.submit`), the cash-day rule in `recordTreasuryMovement`,
`GET/POST /treasury/cash-closings…`, and the "Daily cash close" view of the Treasury tab. No backfill and no script:
closing a day is optional and nothing exists before the first submission.

**Before release (user confirmations — T091):** OD-5 (a zero-difference close is approved by the system), OD-6
(a submitter is limited to their own branch's cash box), OD-10 (the Receptionist may SUBMIT, never approve).

**Deploy order:** run the migrations with the lock runner, then `npm run migration:verify` on a scratch DB. The new
permission is granted to owner, manager, branch manager and receptionist by the migration itself (guarded inserts, so a
second run changes nothing).

**Behaviour change to announce:** once a day's close is SUBMITTED or APPROVED, a user-dated cash movement (a cash expense
payment, a transfer) on or before that day is refused with 409 `CASH_DAY_CLOSED`; an automatic cash event (a counter
payment or refund) of such a day is recorded on the next day with `original_business_date` set. A REJECTED or never-closed
day blocks nothing.

**Rollback:** `down()` refuses while any close exists (it is the audit record of counted cash); with
`FINANCE_MIGRATION_FORCE_DOWN=true` it drops the tables and the permission. The approved difference movements stay in
`treasury_movements` (append-only).

**Staging smoke (S5):** as the Receptionist of branch A preview today's box (expected = opening + cash in − cash out), count
with a difference and no reason (422), then with a reason (SUBMITTED); as the Owner approve (one movement, APPROVED); try a
second submit (409) and a cash transfer dated that day (409 `CASH_DAY_CLOSED`).

---

## Slice 6 — doctor compensation (US3 + US7 AC7: what the clinic owes each doctor)

**What ships:** migration `1730185800000-Compensation` (tables `compensation_agreements`, `compensation_agreement_terms`,
`compensation_entries`, `compensation_payouts`; the append-only triggers; the five permissions `compensation.read`,
`.read_own`, `.manage`, `.payout.request`, `.payout.execute`; sets `compensation_tracking_started_at = now()` for every
tenant that has none), the earning hook in `AppointmentService.changeStatus(→ COMPLETED)`, the refund deduction in
`RefundCompletionService.complete` and the webhook-reconciled refund path, `GET/POST /compensation/…`,
`GET /staff/me/compensation/…`, the compensation figures of the Financial tab (OD-13), and the Compensation tab.
Scripts: `npm run compensation:migrate-agreements` (commission rules → version 1, and the `--catch-up` mode).

**Before release (user confirmation — T108):** **OD-8** (an agreement version cannot start in the past; a retroactive
correction is a manual adjustment). OD-10 grants the Manager `compensation.read|manage|payout.request`; only the Owner
holds `compensation.payout.execute` (FR-027).

**Deploy order (the order matters — visits completed between steps would otherwise earn nothing):**

1. On a **staging snapshot of production**, run the dry run and review the report:
   `npm run compensation:migrate-agreements` (add `-- --tenant <uuid>` for one clinic). It lists, per clinic, the doctors
   that will get a version 1 and every **conflict** — a doctor with several rules for one scope (the old route let them
   collect them; the **latest** rule wins). The Owner of each affected clinic reviews the conflicts **before** production.
2. Deploy the code and run the migrations (lock runner), then `npm run migration:verify` on a scratch DB.
3. **Immediately** run `npm run compensation:migrate-agreements -- --apply`. Version 1 starts on the clinic-local date of
   `compensation_tracking_started_at`, `source = MIGRATED`, with a `compensation_agreement` transition row (no actor).
4. Then `npm run compensation:migrate-agreements -- --catch-up` (dry run) and `-- --catch-up --apply`. Visits completed
   after the go-live and **before** step 3 have no earned entry (no agreement was in force); the catch-up records them through
   the same function and the same source keys as the live hook, then replays the SALES refunds already completed on them.
   A second `--apply` records 0. The doctors' statements list any visit still without an entry as "No agreement was in force".
5. A doctor with **no** legacy rule has no agreement: their visits earn nothing until the Owner creates one (Payments →
   Compensation → Agreements → New version). Create it, then run `--catch-up --apply` again for the visits in between.

**Behaviour change to announce:** a completed visit now records the doctor's earnings in the same transaction. A new
agreement version starts today or later and never changes earlier earnings. A sales refund of a visit whose invoice was fully
paid deducts the doctor's earnings pro rata (capped at what was earned); a refund while the invoice is still owed (a
collection reversal) deducts nothing (OD-12). `POST /staff/:id/commissions` still works but is deprecated: it also creates an
agreement version effective today (409 if a different version already starts today) and increments
`compensation_legacy_commission_adapter_total`.

**Rollback:** `down()` refuses while any agreement, entry or payout exists (they are the record of what doctors are owed);
with `FINANCE_MIGRATION_FORCE_DOWN=true` it drops the four tables and the five permissions and clears the tracking start. The
treasury OUT movements of executed payouts stay in `treasury_movements` (append-only). Reverting the code without the
migration is safe: the tables simply stop receiving rows.

**Verification (staging, S6):** 30% default + a fixed 100 on one service — a visit with that service (300) and another (200)
earns 100 + 60; a 200 refund of a fully paid 400 visit deducts the share once (replaying the completion or the refund event
adds nothing); the Manager requests a payout and gets 403 executing it; the Owner executes (one treasury OUT movement); two
concurrent executions of 1,000 against a pending 1,500 → one 200 and one 409 `INSUFFICIENT_BALANCE`; a doctor reads only their
own statement; the branch manager sees the branch compensation total on the Financial tab but no per-doctor figure.


---

## Slice 7 — month close (US7: a closed month never changes)

**What ships:** migration `1730185900000-FinancePeriodClose` (table `financial_periods`, permission `finance.period.close`, Owner
only), `GET /finance/periods`, `POST /finance/periods/:period/close|reopen` (both need `Idempotency-Key`), `GET
/finance/periods/:period/snapshot`, closed-month serving in the Financial tab, the `period.drift` gauge, the month-close bar on the
Financial tab. No script.

**Before release (user confirmation — T116):** **OD-4**, and a green staging run of `test/finance-periods.e2e-spec.ts`.

**What a close does:** posts the prorated periodic and minimum-guarantee compensation entries (OD-15), stores the month's
snapshot (tiles, branch/doctor/service/channel/day breakdowns, month-end receivables and balances), and from then on refuses
any financial write dated in that month with 409 `PERIOD_CLOSED` (use a reversal or an adjustment dated today instead). Only the
latest closed month can be reopened, with a reason. A retry of a close that already committed is 409 `ALREADY_CLOSED`, never a
second close.

**Deviations from the plan to know about:** the snapshot grain is the clinic-wide month, not per-day × branch × doctor rows; it
serves whole-closed-month windows for clinic-wide callers (partial windows and branch-restricted callers stay live and show the
same figure, because the month is immutable); the reopen transition keeps the headline figures and version, not the whole old
snapshot; the drift gauge covers collections, refunds, expenses and compensation, not sales.

**Rollback:** `down()` refuses while a closed month exists (`FINANCE_MIGRATION_FORCE_DOWN=true` overrides). Reverting the code
without the migration is safe: nothing reads the table.

**Verification (staging, S8):** close the oldest open month as the Owner (periodic entries posted once); a Manager gets 403; an
expense dated in it is 409 `PERIOD_CLOSED`; the Financial tab for that month equals the snapshot; reopen with a reason; a second
close posts no second set of periodic entries.

---

## Slice 8 — profit, cash flow and finance exports (US6)

**What ships:** `GET /analytics/finance/profit`, `GET /analytics/finance/cash-flow`, the five finance exports in the existing
report-export module (financial summary, expenses, treasury movements, compensation statement, receivables aging — each needs
the read permission of its report), the Profit and Cash-flow cards and the export buttons on the Financial tab. No migration,
no script.

**Before release (T121):** staging run of `test/finance-exports.e2e-spec.ts` and the Playwright export download.

**Behaviour to know:** finance exports are built synchronously in the request for the caller (the source methods take the live
user), capped at `FINANCE_EXPORT_ROW_CAP` rows (default 10,000); an over-cap export is refused with a message, never
truncated silently. Treasury-movements and compensation-statement exports need an account / doctor and have no button on the
Financial tab.

**Rollback:** code only.

---

## Phase 11 — polish and verification (what proves the whole feature)

Run these on a disposable database (never a development database you care about) before each release gate:

| Proof | Where | What it shows |
|---|---|---|
| Role × route matrix | `test/finance-authz-matrix.e2e-spec.ts` | every finance route allows exactly the roles the spec table grants |
| Isolation | `test/finance-isolation.e2e-spec.ts` | clinic B's ids are 404, foreign `branchId` is 403, a branch manager never sees another branch, mass assignment is 400, logs hold no bank details or earnings |
| Idempotency | `test/finance-idempotency.e2e-spec.ts` | replay = 200, same key + other payload = 409, 10 concurrent = one effect, for every `[Idem]` route |
| Partial failure | `test/finance-fault-injection.e2e-spec.ts` | a failure after each write of 18 operations leaves nothing behind and the same request then succeeds |
| Validation | `test/finance-validation.e2e-spec.ts` | 3-decimal / zero / negative / over-max amounts, future and impossible dates, missing reasons, unknown fields, closed month, currency |
| Query budgets | `test/finance-query-budget.e2e-spec.ts`, `docs/quality/finance-query-review.md` | no N+1, one grouped balance statement, a warm summary is cached |
| Complete oracle | `src/modules/analytics/finance-oracle.full.real-data.spec.ts` | all 12 Financial tab figures equal hand constants and independent SQL |
| Plans and latency | `scripts/perf/finance-perf.ts` | EXPLAIN of every statement and p50/p95 on 100k visits |

Retention and the demo reset never touch finance history: `RetentionService` refuses every finance table; the demo reset and
tenant offboarding delete a whole clinic's finance rows only through a transaction-scoped trigger switch
(`data-governance/finance-immutable-tables.ts`), and offboarding additionally needs the explicit ledger-purge opt-in.
