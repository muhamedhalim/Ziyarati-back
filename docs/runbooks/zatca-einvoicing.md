# ZATCA e-invoicing through Wafeq: operations runbook

Spec 021. Scope today: B2C simplified invoices and simplified credit notes.

**Nothing here has been verified against the real Wafeq service or ZATCA.** All automated tests use a local simulator
whose answers are our reading of the documentation. Treat provider behaviour as unconfirmed until the Sandbox evidence
pack (section 9) exists.

## 1. Configuration

| Variable | Rule |
|---|---|
| `WAFEQ_ZATCA_MODE` | `disabled` (default), `simulation`, or `simulation_and_production` (needs `NODE_ENV=production`). |
| `WAFEQ_ZATCA_SIMULATION_API_KEY` | `zatca_sim_…` only (boot and every call refuse anything else). Create it in Wafeq: app switcher → E-invoicing Platform → Simulation → Settings → API keys. An accounting key (`wafeq_…`, Settings → API Keys of the accounting app) is refused: Wafeq binds only `zatca_*` keys to one environment. Secret store only. |
| `WAFEQ_ZATCA_PRODUCTION_API_KEY` | `zatca_live_…`; refused unless the mode allows production. |
| `WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION` / `_PRODUCTION` | `whsec_…`. Empty refuses every delivery. The two must differ. |
| `…_PREVIOUS` | The old secret, only while rotating. |
| `WAFEQ_ZATCA_RATE_LIMIT_PER_MIN` | Jobs per minute for each worker (default 60). Filing and XML archiving are separate jobs, so this is roughly 30 invoices a minute. |
| `WAFEQ_ZATCA_REPORTING_ALERT_HOURS` | Default 20 (ZATCA allows 24 for a simplified invoice). |

The API and the worker need the same values. The worker files documents; the API takes webhooks and onboarding.

## 2. Going live for one clinic

Platform console → Clinics → the clinic → **E-invoicing (ZATCA)**. Super admin only; a second factor is asked for when
step-up is enabled. Every change needs a reason and is written to the clinic's activity log.

1. The owner completes the tax profile (Settings → Profile).
2. Turn **VAT invoicing** on. It affects invoices issued from then on and never rewrites one.
3. Switch the stage:
   - **Simulation** exists only on a deployment whose mode is `simulation` (staging, development).
   - **Production** needs: the mode and live key, a complete profile, an approved `vat_certificate` upload, your
     confirmation that the Wafeq plan covers one more connected account, and the clinic's acceptance of the insured
     hold if it has insured invoices.
4. The owner connects the account and registers devices (Settings → Integrations). Invoices are owed to ZATCA from the
   moment the first device becomes active.

Leaving production is refused while documents are submitting, submitted, in error or unknown.

**Before production, tell the clinic:** an invoice ZATCA has not accepted **cannot be printed**. This includes held
insured invoices, non-SAR invoices, rejected ones and anything waiting for a device.

Command-line equivalents (dry run unless `--apply`): `npm run tax-invoicing:switch`, `npm run zatca:stage` (never sets
production).

## 3. OTP and devices

- The owner generates a 6-digit OTP in the Fatoora portal (the **Simulation** portal for simulation). It lasts one
  hour and is used once.
- The OTP is typed into the registration dialog only. Never ask for it by e-mail, chat or ticket, and never paste it
  into a log or an issue. It is not stored.
- One active device per branch that invoices, plus an optional clinic-wide default. A branch without its own device
  uses the default.
- **Registration interrupted** (state "unknown"): use *Check status*. The device is looked up by its generated name and
  adopted, or marked failed.

### Replacing a device

1. Check the E-invoicing tab: nothing on that device may be submitting, submitted, in error or unknown. Revoking is
   refused while it is.
2. Revoke the old device with a reason.
3. Register the new one with a fresh OTP.
4. Documents waiting for a device are picked up by the sweep within minutes.

If a device is lost or its certificate was revoked in Fatoora and documents are stuck on it, do not edit rows by hand;
raise it with Wafeq first (what happens to open documents on a revoked device is unanswered, plan Q-I15).

## 4. Webhooks

In Wafeq: E-invoicing Platform → (Simulation | Production) → Settings → Webhooks, one endpoint per environment,
events `zatca.*`. The settings page (checked 2026-12-07) says each delivery is a POST of
`{event_id, event_type, payload, timestamp}`, signed with the Standard Webhooks headers `webhook-id`,
`webhook-timestamp`, `webhook-signature`, and also carries the secret in `X-Wafeq-Webhook-Secret`. We verify the
signature only (the bare secret header is weaker). The document is read from `payload.document.id`.

- `https://<api host>/api/v1/zatca/webhooks/wafeq/simulation`
- `https://<api host>/api/v1/zatca/webhooks/wafeq/production`

A delivery only prompts the worker to ask Wafeq; its body never sets a status. Polling every minute remains the source
of truth, so a lost delivery delays nothing for long.

**Rotating a secret:** set `…_PREVIOUS` to the current value and the main variable to the new one, deploy, change it
in Wafeq, then remove `…_PREVIOUS` and deploy again.

**Unverified against a real delivery:** that the `whsec_` secret decodes as the Standard Webhooks library expects, and
that documents of connected accounts fire webhooks at all (plan Q-I9). If every delivery is refused or lands as unknown, capture one delivery's headers and
shape (never its secret) and correct `modules/zatca/webhooks/`.

## 5. Monitoring

`GET /metrics` (token protected):

| Series | Alert when |
|---|---|
| `zatca_oldest_unreported_age_seconds` | above 72000 (20 h) for production |
| `zatca_documents{status}` | `FAILED`, `REJECTED`, `UNKNOWN` growing |
| `zatca_stopped_documents{reason}` | any `CALCULATION_MISMATCH`, `PAYMENT_REQUIRED`, `PROVIDER_AUTH`, `PROVIDER_CONFIG`, `BUILD_ERROR` |
| `zatca_webhook_deliveries_total{outcome}` | `rejected` or `unknown_document` rising |

Log markers: `ZATCA_REPORTING_OVERDUE`, `ZATCA_OPERATOR_ATTENTION`, `ZATCA_CREDIT_NOTE_STUCK`,
`ZATCA_WEBHOOK_REFUSED`, `ZATCA_WEBHOOK_UNKNOWN_DOCUMENT`. Alarms on these are not yet defined in the infrastructure
code; create them before production.

## 6. Provider or ZATCA outage

Invoicing and payment continue. Documents queue up and are filed when the service returns; nobody needs to resend.
What does stop is **printing** unfiled invoices.

1. Confirm the outage (Wafeq status, `zatca_documents{status="UNKNOWN"}`).
2. Do nothing to the documents. A lost answer is looked up by reference before anything is sent again.
3. If it may exceed the 24-hour window, inform the affected clinics and record the incident times.
4. After recovery watch the oldest-unreported gauge fall.

To stop all outbound calls (for example a wrong key): set `WAFEQ_ZATCA_MODE=disabled` and deploy. Documents stay as
they are.

## 7. Triage of a stopped document

Clinic → Payments → E-invoicing → *Needs attention*; the document shows its reason, ZATCA's messages and history.

| State / reason | Action |
|---|---|
| `FAILED` (`ZATCA_REJECTED`), `REJECTED` | Fix the data the messages name (usually tax profile or buyer identity), then **Send again**. Same number. |
| `BLOCKED` `PROFILE_INCOMPLETE`, `BUYER_IDENTITY_MISSING`, `ACCOUNT_VAT_MISMATCH` | Clinic corrects the data; Send again. |
| `BLOCKED` `CALCULATION_MISMATCH`, `LINE_TOTAL_MISMATCH`, `BUILD_ERROR` | Engineering. Do not resend until the cause is found. |
| `BLOCKED` `PAYMENT_REQUIRED`, `PERMISSION_DENIED`, `PROVIDER_*` | Platform: Wafeq plan, credits, key. |
| `BLOCKED` `DUPLICATE_NUMBER` | Engineering with Wafeq: compare their document of that number with ours. Never change the invoice number by hand. |
| `BLOCKED` `INSURANCE_HOLD` | Expected until the tax decision on insured invoices. |
| `AWAITING_DEVICE` | Register or fix a device. |
| `WAITING_DEPENDENCY` `ORIGINAL_STOPPED` | Fix the original invoice first; the credit note follows. |
| `UNKNOWN` | Wait; it is resolved automatically. If it persists for hours, check provider reachability. |

Never update `zatca_documents` by hand and never create the same document directly in Wafeq.

## 8. Printing, records and retention

Each finalised invoice has an A4 PDF and, on request, an **80 mm receipt** (Payments → Invoices → *80 mm receipt*; the
PDF page is as long as its content, so print at 100 % on the thermal printer). Neither exists before ZATCA's QR. Test
the printer with a real simulation invoice: scan the printed code, not the screen.

When the signed XML is archived, its UUID, invoice counter (ICV), invoice hash and previous hash are read from it and
shown in the document's details. The layout is taken from ZATCA's published sample; `ZATCA_XML_IDENTIFIERS_MISSING`
in the log means a real file differs. The XML is archived either way.

Frozen payloads, the signed XML, document events and tax figures are tax records: the data-subject erasure tool keeps
them (legal hold). Webhook deliveries are kept 90 days. The retention period of invoices and XML is still to be
confirmed by the tax advisor (plan J10).

## 9. Sandbox verification and evidence pack

Needs: a Wafeq simulation key, the VAT number of the Fatoora simulation taxpayer, and an OTP.

1. `npm run zatca:sim-spike` (see the script header). It answers the open questions about duplicate numbers, rounding,
   error shapes and the XML download. Correct the code where the answers differ from our assumptions.
2. On staging run plan §H cases A to E.
3. Collect for each case the Wafeq document id, status and XML hash:

```sql
SELECT d."document_number", d."document_type", d."status", d."status_reason", d."wafeq_document_id",
       d."xml_sha256", d."xml_uuid", d."xml_counter", d."xml_invoice_hash", d."sent_ts", d."reported_ts", d."warning_count"
  FROM "zatca_documents" d
 WHERE d."tenantId" = '<tenant uuid>' AND d."environment" = 'simulation'
 ORDER BY d."created_at";

SELECT "document_id", "from_status", "to_status", "reason", "http_status", "created_at"
  FROM "zatca_document_events"
 WHERE "tenantId" = '<tenant uuid>' ORDER BY "created_at";

SELECT "environment", "event_type", "outcome", "received_at"
  FROM "zatca_webhook_events" ORDER BY "received_at" DESC LIMIT 50;
```

4. Add the printed PDFs and the result of scanning each QR with the Fatoora QR check.

Simulator results are never evidence of Sandbox verification.

## 10. Open before production

Tax advisor: no credit note for `RETURN` refunds and returned overpayments (J8); zero-rated healthcare services (J6);
insured invoices (J3); cancelled pre-paid visits (J4); retention (J10). Wafeq: the questions in plan §I, the Enterprise
agreement, and payment-means codes 42 and 1 that we assume.
