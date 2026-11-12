-- ===========================================================================
-- PAID ACTIVATION - POST-ACTIVATION VERIFICATION (SUB-01).
--
-- STRICTLY READ-ONLY (one READ ONLY transaction, rolled back). Counts only.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-paid-activation-post.sql
--
-- Run it right after the activation, again after an hour, and on day 1, 7, 13
-- and 15. EXPECTED RESULTS are in the comment under each section.
-- ===========================================================================
\set ON_ERROR_STOP on
BEGIN READ ONLY;

\echo '=== 1. THE STAMP, THE MODE AND THE SWITCHES ================================='
SELECT key, value
  FROM system_settings
 WHERE key IN ('billing.mode', 'billing.paid_activated_at',
               'billing.trial_messages_enabled', 'billing.trial_duration_days')
 ORDER BY key;
-- EXPECT: mode = {"mode":"paid"}; paid_activated_at present with by / reason /
-- clinicsGivenWindow; trial_messages_enabled = true; trial_duration_days = 14.

\echo '=== 2. THE AUDIT ROW ========================================================'
SELECT created_at, "userId", action,
       new_values -> 'clinicsGivenWindow' AS clinics_given_window,
       new_values -> 'previousWindowMessagesCleared' AS ledger_rows_cleared
  FROM audit_logs
 WHERE action = 'platform_admin.billing_mode.paid_activate'
 ORDER BY created_at DESC
 LIMIT 3;
-- EXPECT: exactly ONE row, from the operator, clinics_given_window = the number
-- the readiness report showed.

\echo '=== 3. CLINICS WITH NO WAY IN (the acceptance number) ======================='
WITH cur AS (
  SELECT DISTINCT ON (s."tenantId") s."tenantId", s.status::text AS st, s.ends_at,
         s.auto_renew, s.grace_started_at
    FROM subscriptions s WHERE s.deleted_at IS NULL
   ORDER BY s."tenantId", s.created_at DESC
), grants AS (
  SELECT DISTINCT tenant_id FROM free_access_overrides
   WHERE status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())
)
SELECT count(*) FILTER (WHERE g.tenant_id IS NULL
                          AND NOT COALESCE(t.trial_ends_at > clock_timestamp(), false)
                          AND (c.st IS NULL OR c.st IN ('CANCELLED','SUSPENDED','PENDING_PAYMENT'))) AS locked_no_route,
       count(*) FILTER (WHERE COALESCE(t.trial_ends_at > clock_timestamp(), false)) AS in_trial_window,
       count(*) FILTER (WHERE g.tenant_id IS NOT NULL)                              AS on_admin_grant,
       count(*)                                                                     AS approved_active
  FROM tenants t
  LEFT JOIN cur c    ON c."tenantId" = t.id
  LEFT JOIN grants g ON g.tenant_id = t.id
 WHERE t.deleted_at IS NULL AND t.approval_status = 'APPROVED' AND t.is_active;
-- EXPECT on activation day: locked_no_route = 0. From day 15 it rises by design
-- as windows end - that is the product working (clinics subscribe or stay locked).
-- (Authoritative version: GET /platform/billing/paid-activation -> `uncovered`.)

\echo '=== 4. TRIAL MESSAGES: scheduled, sent, failed ============================='
SELECT stage, status, count(*) AS n
  FROM trial_engagement_messages
 WHERE subscription_id IS NULL
 GROUP BY stage, status
 ORDER BY stage, status;
-- EXPECT within ~10 minutes: one WELCOME per windowed clinic, PENDING -> SENT.
-- DAY_7 / DAY_10 / DAY_13 / ENDED appear (PENDING) on their days.
-- FAILED rows: read last_error; CANCELLED rows: read cancel_reason (a clinic that
-- subscribed has its remaining messages cancelled, which is correct).

\echo '=== 5. EMAIL OUTCOME AND OUTBOX BACKLOG ===================================='
SELECT status, provider, count(*) AS n, max(created_at) AS latest
  FROM email_logs
 WHERE created_at > now() - interval '24 hours'
 GROUP BY status, provider ORDER BY status;
-- EXPECT provider = 'ses' (NOT 'noop') and no growing FAILED / BOUNCED share.
SELECT queue, status::text AS status, count(*) AS n, min(created_at) AS oldest
  FROM outbox_jobs
 WHERE status::text NOT IN ('COMPLETED','SENT','DONE')
 GROUP BY queue, status ORDER BY oldest;
-- EXPECT: nothing older than a few minutes. Old PENDING rows = the worker is not draining.

\echo '=== 6. DISCOVERY: clinics currently hidden from patients ===================='
SELECT count(*) AS locked_clinics_hidden,
       max(computed_at) AS last_refreshed
  FROM public_discovery_locked;
-- EXPECT: 0 on activation day (everyone has a window); last_refreshed within the
-- last minute once the public site has had traffic.

\echo '=== 7. ORPHANED WINDOW STATE (should be none) =============================='
SELECT count(*) AS windows_ending_before_starting
  FROM tenants WHERE trial_ends_at IS NOT NULL AND trial_started_at IS NOT NULL
   AND trial_ends_at <= trial_started_at;
-- EXPECT: 0.

ROLLBACK;
