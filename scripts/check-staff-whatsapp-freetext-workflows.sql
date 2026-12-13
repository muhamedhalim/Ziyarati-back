-- WhatsApp templates production-readiness review 2026-12-13, item 2 — READ-ONLY.
--
-- Since the Phase 1 change, a workflow WHATSAPP action WITHOUT an approved
-- template (free text) is sent only inside Meta's 24 h customer-service window
-- and is otherwise SKIPPED. The window is read from the patient's inbound
-- messages, so a STAFF recipient (no customer id, no inbound timeline) is
-- ALWAYS skipped. This report sizes that impact before a decision is taken.
-- Nothing is changed by this script.
--
-- Usage:   psql "$DATABASE_URL" -f scripts/check-staff-whatsapp-freetext-workflows.sql
BEGIN READ ONLY;

\echo '== 1. Workflows with a free-text WhatsApp action to STAFF (always skipped now) =='
SELECT t.name AS clinic, w.id AS workflow_id, w.name AS workflow, w.is_active,
       (a.ord - 1) AS action_index
  FROM workflows w
  JOIN tenants t ON t.id = w."tenantId"
  CROSS JOIN LATERAL jsonb_array_elements(w.actions) WITH ORDINALITY AS a(spec, ord)
 WHERE upper(a.spec->>'type') = 'WHATSAPP'
   AND upper(a.spec->>'recipientType') = 'STAFF'
   AND coalesce(a.spec->'config'->>'templateId', '') = ''
 ORDER BY w.is_active DESC, t.name, w.name;

\echo '== 2. Same, for CUSTOMER recipients (skipped only when the patient has not written in 24 h) =='
SELECT count(*) FILTER (WHERE w.is_active) AS active_actions,
       count(*)                            AS all_actions,
       count(DISTINCT w."tenantId")        AS clinics
  FROM workflows w
  CROSS JOIN LATERAL jsonb_array_elements(w.actions) AS a(spec)
 WHERE upper(a.spec->>'type') = 'WHATSAPP'
   AND upper(a.spec->>'recipientType') = 'CUSTOMER'
   AND coalesce(a.spec->'config'->>'templateId', '') = '';

ROLLBACK;
