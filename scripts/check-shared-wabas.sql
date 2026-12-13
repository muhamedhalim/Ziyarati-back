-- WhatsApp templates audit 2026-12-13 (R3 / Phase 2) — READ-ONLY report of
-- WhatsApp Business Accounts (WABAs) connected by MORE THAN ONE clinic.
--
-- Policy (approved 2026-12-13): one WABA belongs to one clinic. Templates,
-- their approvals, the quality rating and the 250-template cap all live on the
-- WABA at Meta, so two clinics on one WABA would share (and could delete) each
-- other's templates. New connections are refused by Embedded Signup
-- (`MetaEmbeddedSignupService.assertWabaAvailable`); this report finds the ones
-- that existed before that check. Nothing is changed by this script — resolving
-- a hit (which clinic keeps the WABA) is a business decision.
--
-- Usage:   psql "$DATABASE_URL" -f scripts/check-shared-wabas.sql
BEGIN READ ONLY;

\echo '== 1. WABAs held by more than one clinic (live accounts only) =='
SELECT a.waba_id,
       count(DISTINCT a."tenantId")                         AS clinics,
       array_agg(DISTINCT t.name ORDER BY t.name)           AS clinic_names,
       count(*)                                             AS live_numbers
  FROM whatsapp_accounts a
  JOIN tenants t ON t.id = a."tenantId"
 WHERE a.deleted_at IS NULL
   AND a.waba_id IS NOT NULL
 GROUP BY a.waba_id
HAVING count(DISTINCT a."tenantId") > 1
 ORDER BY clinics DESC, a.waba_id;

\echo '== 2. Template rows on those shared WABAs, per clinic (what a webhook would update for several clinics) =='
WITH shared AS (
  SELECT waba_id
    FROM whatsapp_accounts
   WHERE deleted_at IS NULL AND waba_id IS NOT NULL
   GROUP BY waba_id
  HAVING count(DISTINCT "tenantId") > 1
)
SELECT tpl.waba_id, t.name AS clinic, tpl.status, count(*) AS templates
  FROM whatsapp_templates tpl
  JOIN shared s ON s.waba_id = tpl.waba_id
  JOIN tenants t ON t.id = tpl."tenantId"
 WHERE tpl.deleted_at IS NULL
 GROUP BY tpl.waba_id, t.name, tpl.status
 ORDER BY tpl.waba_id, t.name, tpl.status;

\echo '== 3. APPROVED templates with no WABA of their own or of their account (refused by the send path since G5) =='
SELECT t.name AS clinic, tpl.name AS template, tpl.language, tpl.status
  FROM whatsapp_templates tpl
  JOIN tenants t ON t.id = tpl."tenantId"
  LEFT JOIN whatsapp_accounts a ON a.id = tpl."whatsappAccountId"
 WHERE tpl.deleted_at IS NULL
   AND tpl.status = 'approved'
   AND tpl.waba_id IS NULL
   AND a.waba_id IS NULL
 ORDER BY t.name, tpl.name, tpl.language;

\echo '== 4. Legacy rows with no WABA of their own, sendable only through their account''s CURRENT WABA (fallback) =='
-- `templateWabaId` falls back to the account's WABA. That is right while the
-- account still holds the WABA the template was created on; after a reconnect
-- to ANOTHER WABA the fallback would attribute the row to the wrong WABA. The
-- first full pull (daily reconcile, or "Sync from Meta") repairs a row whose
-- `provider_template_id` Meta lists on that WABA; `never_synced` rows were
-- never seen by a pull and are the ones to review.
SELECT t.name AS clinic, tpl.name AS template, tpl.language, tpl.status,
       a.waba_id AS fallback_waba,
       tpl.provider_template_id IS NOT NULL AS has_meta_id,
       tpl.last_synced_at IS NULL AS never_synced
  FROM whatsapp_templates tpl
  JOIN tenants t ON t.id = tpl."tenantId"
  JOIN whatsapp_accounts a ON a.id = tpl."whatsappAccountId"
 WHERE tpl.deleted_at IS NULL
   AND tpl.waba_id IS NULL
   AND a.waba_id IS NOT NULL
   AND tpl.status <> 'draft'
 ORDER BY t.name, tpl.name, tpl.language;

ROLLBACK;
