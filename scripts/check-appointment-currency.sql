-- Spec 018 (T6, FR-004b) — READ-ONLY report: appointments whose stored currency
-- differs from their clinic's configured currency.
--
-- Before the fix the booking currency could be chosen by the caller
-- (`POST /appointments` accepted `currency`), so a SAR clinic could hold
-- appointments stored as USD. Nothing is changed by this script and the fix does
-- NOT rewrite existing rows (a stored amount stays in the currency it was
-- recorded in); financial figures simply report only reporting-currency
-- records and disclose the rest (spec 018 "Financial Metric Definitions").
--
-- Usage:   psql "$DATABASE_URL" -f scripts/check-appointment-currency.sql
-- Review the per-tenant counts before the slice-2 release; a large count for a
-- tenant means its figures will show "other currency" notices.
BEGIN READ ONLY;

\echo '== Appointments whose currency differs from the clinic currency (per clinic) =='
SELECT t.id AS tenant_id,
       t.name AS tenant_name,
       COALESCE(NULLIF(btrim(ts.currency), ''), 'SAR') AS clinic_currency,
       a.currency AS appointment_currency,
       count(*) AS appointments,
       min(a.created_at)::date AS first_created,
       max(a.created_at)::date AS last_created
  FROM appointments a
  JOIN tenants t ON t.id = a."tenantId"
  LEFT JOIN tenant_settings ts ON ts.tenant_id = a."tenantId"
 WHERE upper(btrim(a.currency)) <> upper(COALESCE(NULLIF(btrim(ts.currency), ''), 'SAR'))
 GROUP BY t.id, t.name, COALESCE(NULLIF(btrim(ts.currency), ''), 'SAR'), a.currency
 ORDER BY appointments DESC, t.name;

\echo '== Clinics whose configured currency is not a supported 2-decimal payment currency =='
SELECT t.id AS tenant_id,
       t.name AS tenant_name,
       ts.currency AS configured_currency
  FROM tenant_settings ts
  JOIN tenants t ON t.id = ts.tenant_id
 WHERE ts.currency IS NOT NULL
   AND upper(btrim(ts.currency)) NOT IN ('SAR','AED','QAR','EGP','USD','EUR','GBP')
 ORDER BY t.name;

ROLLBACK;
