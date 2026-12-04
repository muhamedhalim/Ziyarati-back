-- ===========================================================================
-- PAID-MODE ACTIVATION — PHASE 0: production inventory (subscription audit
-- 2026-11-11, plan: SUB-01 .. SUB-21).
--
-- STRICTLY READ-ONLY. The whole script runs inside one READ ONLY transaction
-- that is rolled back at the end, so even a typo cannot write. It returns
-- COUNTS AND CONFIGURATION ONLY — no clinic names, emails or phone numbers.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-paid-activation-readiness.sql
--
-- WHO RUNS IT: an operator with a read-only database role. Claude has no
-- production credentials and does not run this.
--
-- WHAT EACH SECTION ANSWERS
--   1. MODE          billing.mode today (no row = FREE, the code default),
--                    trial duration, trial-message switch + interval.
--   2. CLINICS       how many approved clinics would be affected by the flip,
--                    split by trial-window state x subscription state.
--   3. WOULD-BE-LOCKED  approved+active clinics that the access policy would
--                    DENY the instant billing.mode becomes paid (no admin
--                    free access, no running window, no usable subscription).
--                    This is the SUB-01 blast radius. Expect > 0 today.
--   4. PLANS         every plan with all its limit columns (NULL = unlimited)
--                    so the "Start" (lowest paid) limits can be read off.
--   5. CATALOG       resource price catalog (unit price per add-on item) —
--                    the source for trial-overage pricing (decision D3).
--   6. MESSAGES      last 7 days of email logs by template/status and the
--                    outbox backlog — proves whether email really goes out
--                    and whether the worker drains the queue.
--   7. TRIAL MSGS    trial_engagement_messages by status (legacy trials only).
--   8. FREE ACCESS   admin free-access grants currently active.
-- ===========================================================================
\set ON_ERROR_STOP on
BEGIN READ ONLY;

\echo '=== 1. MODE AND SETTINGS ==================================================='
SELECT key, value
  FROM system_settings
 WHERE key IN ('billing.mode',
               'billing.trial_duration_days',
               'billing.trial_messages_enabled',
               'billing.trial_followup_interval_days')
 ORDER BY key;
-- Builds from 2026-12-04 IGNORE this row: the platform is locked to PAID
-- (LOCKED_BILLING_MODE). Before deploying such a build, run this script: the
-- clinics section 2 reports as locked are refused from the moment it is live.
-- Older builds: no 'billing.mode' row => the code default FREE applies.

\echo '=== 2. APPROVED CLINICS: trial window x subscription ======================='
WITH cur AS (
  SELECT DISTINCT ON (s."tenantId") s."tenantId", s.status::text AS sub_status,
         s.ends_at, s.auto_renew
    FROM subscriptions s
   WHERE s.deleted_at IS NULL
   ORDER BY s."tenantId", s.created_at DESC
)
SELECT CASE
         WHEN t.trial_started_at IS NULL            THEN 'no_window'
         WHEN t.trial_ends_at > clock_timestamp()   THEN 'window_running'
         ELSE                                            'window_spent'
       END                              AS trial_window,
       COALESCE(c.sub_status, 'none')   AS subscription,
       count(*)                         AS clinics
  FROM tenants t
  LEFT JOIN cur c ON c."tenantId" = t.id
 WHERE t.deleted_at IS NULL
   AND t.approval_status = 'APPROVED'
   AND t.is_active
 GROUP BY 1, 2
 ORDER BY 1, 2;

\echo '=== 3. WOULD BE DENIED THE INSTANT billing.mode = paid ====================='
WITH cur AS (
  SELECT DISTINCT ON (s."tenantId") s."tenantId", s.status::text AS sub_status,
         s.ends_at
    FROM subscriptions s
   WHERE s.deleted_at IS NULL
   ORDER BY s."tenantId", s.created_at DESC
), grants AS (
  SELECT DISTINCT tenant_id
    FROM free_access_overrides
   WHERE status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())
)
SELECT count(*) AS approved_active_clinics,
       count(*) FILTER (WHERE g.tenant_id IS NULL
                          AND NOT COALESCE(t.trial_ends_at > clock_timestamp(), false)
                          AND (c.sub_status IS NULL
                               OR c.sub_status IN ('CANCELLED','SUSPENDED','PENDING_PAYMENT'))
                       ) AS would_be_locked_now,
       count(*) FILTER (WHERE g.tenant_id IS NULL
                          AND COALESCE(t.trial_ends_at > clock_timestamp(), false)
                       ) AS covered_by_running_window,
       count(*) FILTER (WHERE g.tenant_id IS NOT NULL) AS covered_by_admin_grant,
       count(*) FILTER (WHERE g.tenant_id IS NULL
                          AND NOT COALESCE(t.trial_ends_at > clock_timestamp(), false)
                          AND c.sub_status IN ('ACTIVE','TRIAL','PAST_DUE','GRACE_EXPIRED')
                       ) AS covered_by_subscription
  FROM tenants t
  LEFT JOIN cur c    ON c."tenantId" = t.id
  LEFT JOIN grants g ON g.tenant_id = t.id
 WHERE t.deleted_at IS NULL
   AND t.approval_status = 'APPROVED'
   AND t.is_active;
-- would_be_locked_now is the SUB-01 number: every one of those clinics gets
-- 403 NO_ACTIVE_SUBSCRIPTION on all gated routes the moment the mode flips.

\echo '=== 4. PLANS AND LIMITS (NULL = unlimited) ================================='
SELECT p.name, p.price, p.billing_cycle, p.is_active, p.is_custom,
       p.max_branches, p.max_users, p.max_customers, p.max_appointments,
       p.max_whatsapp_messages, p.max_campaigns, p.max_ai_tokens,
       p.max_uploaded_files, p.max_storage_bytes,
       p.max_knowledge_base_files, p.max_training_files,
       (SELECT count(*) FROM subscriptions s
         WHERE s."planId" = p.id AND s.deleted_at IS NULL
           AND s.status::text <> 'CANCELLED') AS live_subscribers
  FROM subscription_plans p
 ORDER BY p.price::numeric, p.name;

\echo '=== 5. RESOURCE PRICE CATALOG (overage pricing source) ====================='
SELECT item_key, kind, unit_label, unit_size, unit_price_minor, currency,
       min_quantity, max_quantity, is_active
  FROM resource_price_catalog
 ORDER BY kind, item_key;

\echo '=== 6. EMAIL + OUTBOX HEALTH (last 7 days) ================================='
SELECT template, status, provider, count(*) AS n,
       min(created_at) AS first_at, max(created_at) AS last_at
  FROM email_logs
 WHERE created_at > now() - interval '7 days'
 GROUP BY template, status, provider
 ORDER BY template, status;

SELECT queue, job_name, status::text AS status, count(*) AS n,
       min(created_at) AS oldest_pending
  FROM outbox_jobs
 WHERE created_at > now() - interval '7 days'
 GROUP BY queue, job_name, status
 ORDER BY queue, job_name, status;
-- provider = 'noop' on SENT rows means email is NOT really leaving the system.
-- PENDING outbox rows older than a few minutes mean the worker is not draining.

\echo '=== 7. LEGACY TRIAL-ENGAGEMENT LEDGER ======================================'
SELECT stage, status, count(*) AS n
  FROM trial_engagement_messages
 GROUP BY stage, status
 ORDER BY stage, status;

\echo '=== 8. ACTIVE ADMIN FREE-ACCESS GRANTS ====================================='
SELECT count(*) AS active_grants,
       count(*) FILTER (WHERE ends_at IS NULL) AS unlimited_grants
  FROM free_access_overrides
 WHERE status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now());

ROLLBACK;
