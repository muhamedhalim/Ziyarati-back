# Financial Rules

The one definition of every clinic financial figure (constitution LXXVI / LXXXII).
Source of truth for the wording: `specs/018-financial-management/spec.md`, "Financial Metric
Definitions". Code comments point here. When a formula changes, change this file in the same
pull request.

Applies to every metric:

- tenant-scoped and branch-scopable;
- one reporting currency per clinic. Amounts in other currencies are excluded and disclosed,
  never converted;
- clinic-local day boundaries; a period is the selected `[from, to]` in clinic-local days
  (queried as the half-open range `[from, to + 1 day)`);
- platform money (add-ons, billing upgrades, subscriptions) is always excluded;
- money is integer minor units (`common/utils/money.util.ts`); every supported currency has
  2 minor digits (`SUPPORTED_PAYMENT_CURRENCIES`).

## Metrics

| Metric | Formula | Date basis | Refund treatment | Authority (one implementation) |
|---|---|---|---|---|
| **Gross Sales** | Σ pre-discount value of recognised sales. Visits: the pre-promotion value (sale value if none). Non-visit invoices: the invoice subtotal (a hand-made invoice with no stored subtotal counts total + its discount, so Net = Gross − Discounts always holds). Voiding an issued non-visit invoice posts the negative subtotal on the void date | Visit: completion. Manual invoice: issue date; its void: void date | Not reduced by refunds | `ConsultationSalesService` + `consultation_sale_lines` |
| **Discounts** | Σ (pre-promotion value − sale value) for visits + Σ discounts on issued **manual** invoices not linked to a visit. A visit invoice's discount is never added again | As Gross Sales | Not affected | `ConsultationSalesService` |
| **Net Sales** | Gross Sales − Discounts | As above | Not reduced by refunds | `ConsultationSalesService` |
| **Gross Collections** *(supporting)* | Σ payment amount of captured clinic payments (paid, partially refunded, refunded) | Payment paid time (creation time if missing) | Before refunds | `payments/collected-revenue.sql.ts` |
| **Refunds** | Σ completed refund amounts on clinic payments, split into **sales refund**, **collection reversal** and **prepayment refund**. The class is fixed at completion: RETURN effect → collection reversal; else linked to a recognised visit sale or an issued non-visit invoice → sales refund; else prepayment. A legacy refund (no stored effect) counts as a credit | Refund completion time | All three reduce Collected Revenue; only sales refunds reduce Operating Profit and compensation | `payments/collected-revenue.sql.ts` (`classifyRefund`) |
| **Collected Revenue** | Gross Collections in the period − Refunds completed in the period (may be negative) | Collections: paid time. Refunds: completion time | Subtracted in the period the refund completes; earlier periods never change | `payments/collected-revenue.sql.ts` |
| **Outstanding Receivables** | Σ balance due of issued, non-void, non-insurance invoices; balance due = max(total − credits − (paid − returned), 0) | Point in time "as of" D, from dated events; aged by issue date | A refund completed on an invoice that was not fully paid *returns* money (still owed); one completed on a fully paid invoice is a *credit* | `payments/invoice-collection.ts` (`balanceDueCents`), stored as `invoices.balance_due` |
| **Operating Expenses** | Σ posted expense amounts (allocated share per branch) − Σ reversals and credits. Excludes doctor compensation and transfers. Includes one system expense per payout (gross − net) under "payment processing fees" | Date incurred (accrual). Fee expense: payout date | Vendor refunds and credits reduce expenses on their own date | `ExpenseQueryService.totals` |
| **Doctor Compensation** | Σ earned + Σ adjustments (periodic, minimum top-ups, manual, refund deductions). Percentage terms: rate × the line's allocated sale value. Fixed terms: the agreed amount | Earning: visit completion. Adjustments: own date | A sales refund records a per-line deduction = line earned × (refund ÷ visit eligible value), capped at what the line earned; the final refund deducts the exact remainder | `staff/compensation/compensation-totals.sql.ts` (`queryDoctorCompensation`: EARNED + REFUND_DEDUCTION + PERIODIC + MINIMUM_TOPUP + ADJUSTMENT by clinic-local `earned_on`; a doctor opening balance is a debt carried in, not an expense) and `CompensationLedgerService.statement` / `.balances` (pending = Σ entries − Σ EXECUTED payouts); the formula itself in `compensation-calc.ts` |
| **Operating Profit** | Net Sales − Sales Refunds − Operating Expenses − Doctor Compensation | Accrual dates above | Sales refunds only | `FinancialAnalyticsService.summary` (composition only) |
| **Cash Flow** | Net cash flow = Σ treasury inflows − Σ outflows, excluding transfers between the clinic's own accounts in every scope (shown on their own line) | Movement business date | Refunds paid are outflows on the refund date | `treasury/treasury-balances.sql.ts` (`queryNetCashFlow`, `queryCashFlowByCategory`, `queryCashFlowByAccount` — one filter, so Σ categories = the net), composed by `FinancialAnalyticsService.cashFlow`; account balances: `queryBalances` (one grouped statement for every account) |

All twelve metrics are implemented (release slices 2–7; slice 8 adds profit, cash flow and the finance exports). A metric whose capability has not gone live for the window (treasury / compensation tracking start) returns `null` and is listed in `pending` — "not tracked", never 0. Every consumer of Collected Revenue — dashboard KPIs, daily/monthly reports, staff performance, targets — reads the one authority `payments/collected-revenue.sql.ts`.

The complete figure set is proved against hand-derived constants and independent SQL in `src/modules/analytics/finance-oracle.full.real-data.spec.ts` (T131) and `financial-analytics.real-data.spec.ts`; when a formula changes, change this file and those oracles in the same pull request.

**Idempotency of the money writes.** Every `[Idem]` route requires the `Idempotency-Key` header. Creates and money movements record the key: a replay returns the original result (200) and a different payload under the same key is 409 `KEY_REUSED`. Two routes are idempotent by a natural key instead (one opening balance per doctor, one agreement version per start date): a replay is 200, a different payload is 409 with the specific code of the conflict (`OPENING_BALANCE_EXISTS`, `INVALID_STATE`). Decisions (approve / reject / execute) and the month close require the header and take effect once through their state machine. Proved by `test/finance-idempotency.e2e-spec.ts`.

**Immutable history.** Financial history is append-only (FR-083): retention sweeps never touch it, and only a whole-clinic removal (demo reset, tenant offboarding with the explicit ledger-purge opt-in) may delete it, through a transaction-scoped trigger switch (`data-governance/finance-immutable-tables.ts`).

## Calculation rules

- **Rounding**: half-up to the cent, per line (`roundHalfUpCents`).
- **Allocation** (shared expenses, visit lines): `allocateLargestRemainder` — the parts always
  sum to the total exactly; the remainder goes to the largest share, ties to the first by
  input order (FR-085).
- **Collected by payment method** (`payments/collection-methods.ts`): Gross Collections split into
  cash, card (with each scheme), bank transfer and online, plus the total. A mixed payment is one
  payment row per method, so each part counts once under its own method. The payments page
  (`GET /payments/collections`), the Daily cash close and the cash shifts share this one rule. The
  close lists the money its branch took that day; a shift lists the counter money (not online) its
  branch took while the shift was open. Only cash enters the cash box and its expected balance.
- **Branch of a payment**: the invoice's branch; an invoice with no branch takes the branch named
  on the payment, whatever the method, and the payment row keeps it.
- **Proration** (monthly fixed compensation and minimum guarantees, OD-15):
  `prorateMonthly(amountCents, coveredDays, daysInMonth)`; covering the whole month returns the
  full amount.
- **Tracking start**: treasury and compensation figures before their go-live show "not tracked",
  never 0 (R11).
- **Closed months** are served from the stored snapshot and never change (SC-009).
- **Self-approval** (OD-16): allowed only when no other active user holds the approving
  permission; always flagged (FR-066).
