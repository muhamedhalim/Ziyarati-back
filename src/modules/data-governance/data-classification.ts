/**
 * Data classification registry (residency plan P16 / section 5).
 *
 * One row per database table: which of the plan's data classes it holds, whose
 * data it is, and why it exists. It is METADATA ONLY — no schema change, no
 * runtime behaviour depends on it — and it is the input to the DPIA inventory
 * (`dpia-inventory.ts`) and to the erasure / retention completeness checks.
 *
 * `data-classification.spec.ts` builds the real TypeORM entity metadata and
 * fails when a table has no row here (a new entity must be classified) or a row
 * names a table that no longer exists.
 *
 * Classes (plan section 5). A table lists EVERY class it can hold, strictest
 * relevant first; it is classified by what it CAN contain, not by what a typical
 * row does:
 *   D0 public · D1 internal / infrastructure · D2 personal · D3 sensitive
 *   identifiers (national ID, insurance no.) · D4 health · D5 payment ·
 *   D6 authentication / secrets · D7 audit · D8 operational telemetry (treated
 *   as D2/D4 until its payload is verified clean).
 *
 * This is a technical inventory, not a legal determination: a classification
 * here does not decide what the law permits, only what controls apply.
 */

export type DataClass =
  | 'D0'
  | 'D1'
  | 'D2'
  | 'D3'
  | 'D4'
  | 'D5'
  | 'D6'
  | 'D7'
  | 'D8';
export type DataSubject = 'patient' | 'staff' | 'clinic' | 'platform';

export interface TableClassification {
  table: string;
  classes: DataClass[];
  /** Whose personal data the table can hold. Empty for D0/D1 tables. */
  subjects: DataSubject[];
  purpose: string;
}

type Row = [table: string, classes: string, subjects: string, purpose: string];

const P = 'patient';
const S = 'staff';
const C = 'clinic';

// prettier-ignore
const ROWS: Row[] = [
  // ── AI ──────────────────────────────────────────────────────────────────
  ['ai_agents', 'D1', '', 'AI agent configuration per tenant'],
  ['ai_batch_items', 'D2,D4', P, 'Items of an OpenAI batch job; carry conversation content'],
  ['ai_batch_jobs', 'D1', '', 'OpenAI batch job bookkeeping'],
  ['ai_conversations', 'D2,D4', P, 'AI chat sessions; session JSON holds booking state (names, phones)'],
  ['ai_cost_logs', 'D1', '', 'AI spend accounting'],
  ['ai_execution_metrics', 'D1', '', 'AI latency and outcome metrics'],
  ['ai_knowledge_bases', 'D1', '', 'Clinic-authored knowledge for retrieval'],
  ['ai_memories', 'D2,D4', P, 'Long-term per-patient AI memory; embeddings sit in a sidecar that cascades'],
  ['ai_messages', 'D2,D4', P, 'AI chat transcript'],
  ['ai_prompts', 'D1', '', 'Tenant prompt configuration'],
  ['ai_training_files', 'D1', '', 'Clinic knowledge uploads'],
  ['ai_usage_logs', 'D1', '', 'AI token usage'],
  ['tenant_ai_deployments', 'D6', '', 'Per-tenant AI route with an encrypted provider key'],
  // ── Analytics / reporting ───────────────────────────────────────────────
  ['analytics_events', 'D8', '', 'Product analytics events'],
  ['daily_reports', 'D1', '', 'Aggregated daily report'],
  ['monthly_reports', 'D1', '', 'Aggregated monthly report'],
  ['dashboard_metrics', 'D1', '', 'Aggregated dashboard counters'],
  ['export_jobs', 'D2,D4', P, 'Report export jobs; the produced file can hold patient rows'],
  ['usage_report_schedules', 'D2', S, 'Scheduled usage report recipients'],
  // ── Appointments / scheduling / queue ───────────────────────────────────
  ['appointments', 'D2,D4', P, 'Bookings; the service and notes can reveal a condition'],
  ['appointment_services', 'D2', P, 'Services on a booking'],
  ['appointment_cancellations', 'D2,D4', P, 'Cancellation record; reason is free text'],
  ['appointment_history', 'D2', P, 'Booking change history'],
  ['consultation_sales', 'D1', '', 'Sales ledger: one amount/currency/branch/staff-id row per started consultation; holds no patient identifier, only the appointment id'],
  ['appointment_notes', 'D4', P, 'Staff free-text notes on a booking'],
  ['appointment_reschedules', 'D2', P, 'Reschedule record'],
  ['appointment_status_logs', 'D2', P, 'Booking status transitions'],
  ['blocked_slots', 'D1', '', 'Blocked calendar time'],
  ['calendar_slots', 'D1', '', 'Calendar slots'],
  ['holidays', 'D1', '', 'Clinic holidays'],
  ['waitlist_entries', 'D2', P, 'Waitlist'],
  ['waitlist_offers', 'D2', P, 'Waitlist offers'],
  ['queue_entries', 'D2', P, 'Walk-in queue'],
  ['queue_pending_resolutions', 'D2,D4', P, 'Owner decision on an unprocessed past-day queue visit; note is free text'],
  ['patient_action_links', 'D6', P, 'Hashed single-use patient action tokens'],
  // ── Auth / RBAC ─────────────────────────────────────────────────────────
  ['users', 'D2,D6', S, 'Staff accounts and password hashes'],
  ['patients', 'D2,D6', P, 'Patient accounts (marketplace): phone, profile, encrypted national id; legacy password hash column'],
  ['patient_sessions', 'D6', P, 'Hashed marketplace patient refresh tokens (spec 022)'],
  ['patient_dependents', 'D2', P, 'Family members a marketplace patient books for; encrypted national id (spec 022)'],
  ['patient_customer_links', 'D2', P, 'Links a marketplace account to its clinic patient records (spec 022)'],
  ['patient_favorites', 'D2', P, 'Clinics and doctors a marketplace patient saved (spec 022)'],
  ['patient_communication_preferences', 'D2', P, "A marketplace patient's reminder, recall and channel choices (spec 022)"],
  ['patient_consent_events', 'D2', P, 'Append-only consents a marketplace patient gave or withdrew, with the wording version (spec 022)'],
  ['roles', 'D1', '', 'Roles'],
  ['permissions', 'D1', '', 'Permission catalogue'],
  ['role_permissions', 'D1', '', 'Role to permission mapping'],
  ['user_roles', 'D1', '', 'User to role mapping'],
  ['refresh_tokens', 'D6', S, 'Hashed refresh tokens'],
  ['password_resets', 'D6', S, 'Hashed password-reset tokens'],
  ['user_mfa', 'D6', S, 'Encrypted TOTP seed and lockout state for staff MFA'],
  ['user_mfa_recovery_codes', 'D6', S, 'Hashed single-use MFA recovery codes'],
  ['mfa_challenges', 'D6', S, 'Single-use MFA login/enrolment challenges (ids and attempt counters only)'],
  ['data_encryption_keys', 'D6', '', 'KMS-wrapped data keys for field encryption (no key material in the clear)'],
  ['api_keys', 'D6', C, 'Hashed integration API keys'],
  ['api_logs', 'D8', S, 'API request log; stores client IP'],
  // ── Audit ───────────────────────────────────────────────────────────────
  ['data_subject_requests', 'D7', 'patient,staff', 'Data-subject request trail: ids, type, status, counts (no personal data in the row)'],
  ['deletion_evidence', 'D7', '', 'Append-only proof of what a deletion touched (no personal data in the row)'],
  ['audit_logs', 'D7', S, 'Clinic activity log'],
  ['clinical_access_logs', 'D7', 'patient,staff', 'Who read which patient record (read-audit)'],
  ['verification_audit_logs', 'D7', S, 'Clinic verification audit'],
  // ── Billing / payments (D5) ─────────────────────────────────────────────
  ['billing_upgrade_requests', 'D5', C, 'Plan upgrade requests'],
  ['billing_upgrade_request_events', 'D5', C, 'Upgrade request events'],
  ['invoices', 'D5,D3', P, 'Patient invoices; a VAT invoice freezes the buyer name and, when zero-rated, the national ID (encrypted)'],
  ['tenant_tax_profiles', 'D1', C, 'Which tax profile version a clinic is on, and its VAT-invoicing switch'],
  ['tenant_tax_profile_versions', 'D1,D5', C, 'Append-only clinic tax identity: VAT and commercial registration numbers, legal name, address'],
  ['zatca_connected_accounts', 'D1,D5', C, 'Clinic e-invoicing accounts at the provider: VAT number and provider id'],
  ['zatca_devices', 'D1', C, 'Clinic e-invoicing devices; the one-time password is never stored'],
  ['zatca_documents', 'D5,D3', P, 'Invoices reported to ZATCA: figures, QR code and, encrypted, the document as sent (names the buyer and national ID only when zero-rated); a credit note also keeps its service names and the reason given for it'],
  ['zatca_webhook_events', 'D7', C, 'Signed provider deliveries: ids, event type and outcome, never the body'],
  ['zatca_document_events', 'D7', C, 'Append-only history of each reported document; codes only'],
  ['invoice_items', 'D5', P, 'Invoice lines'],
  ['payments', 'D2,D5', P, 'Patient payments; metadata and failure text can hold payer details'],
  ['payment_links', 'D5,D6', P, 'Payment link tokens'],
  ['payment_reconciliation_exceptions', 'D5', '', 'Reconciliation discrepancies'],
  ['merchant_accounts', 'D5', C, 'Clinic merchant accounts at the payment provider'],
  ['refunds', 'D5', P, 'Refunds'],
  ['refund_items', 'D5', P, 'Invoice lines returned by a refund'],
  // Financial Management (spec 018): clinic money records. Append-only history (FR-083): never purged by retention.
  ['treasury_accounts', 'D5', C, 'Cash boxes, bank accounts and gateway clearing; a bank account holds a bank name and the last four digits only'],
  ['treasury_movements', 'D5', C, 'Append-only money movements per account; no payer identity, only source references'],
  ['treasury_movement_matches', 'D5', C, 'Bank-statement reconciliation links (a statement reference per movement)'],
  ['treasury_adjustments', 'D5,D7', C, 'Proposed and decided balance corrections with the proposer, decider and reason'],
  ['cash_closings', 'D5', C, 'Daily cash close per branch cash box'],
  ['cash_closing_submissions', 'D5,D7', C, 'Append-only counted-cash submissions with the counting user and reason'],
  ['cash_register_shifts', 'D5,D7', C, 'Cash register shifts: who opened and closed a branch cash box, counted opening and closing cash, expected amount and variance'],
  ['cash_shift_variance_reasons', 'D5,D7', C, 'Append-only reasons (amount and text) of a cash register shift variance, with the staff member who recorded them'],
  ['expense_categories', 'D1', C, 'Clinic expense categories (system and custom)'],
  ['expenses', 'D5,D2', C, 'Clinic costs; the payee is free text and may name a supplier who is an individual'],
  ['expense_allocations', 'D5', C, 'Append-only per-branch share of an expense'],
  ['expense_payments', 'D5', C, 'Append-only payments and payee refunds of an expense, linked to the treasury movement'],
  ['recurring_expense_rules', 'D5,D2', C, 'Recurring cost rules (payee is free text)'],
  ['compensation_agreements', 'D5,D2', S, 'Append-only doctor compensation agreement versions'],
  ['compensation_agreement_terms', 'D5', S, 'Append-only rate terms of an agreement version'],
  ['compensation_entries', 'D5,D2', S, 'Append-only doctor earnings, deductions and adjustments (per-doctor earnings are restricted, OD-13)'],
  ['compensation_payouts', 'D5,D2', S, 'Doctor payout requests, approvals and execution'],
  ['consultation_sale_lines', 'D1', '', 'Per-service-line sale amounts of a started consultation; no patient identifier'],
  ['tenant_finance_settings', 'D1', C, 'Per-clinic finance settings and capability go-live dates'],
  ['financial_periods', 'D5', C, 'Closed-month snapshots of the clinic financial figures'],
  ['finance_state_transitions', 'D7,D5', C, 'Append-only in-transaction history of financial state changes (ids, statuses, amounts; never bank details)'],
  ['transactions', 'D5', P, 'Ledger transactions'],
  ['settlements', 'D5', C, 'Payout settlements'],
  ['settlement_items', 'D5', C, 'Settlement lines'],
  ['resource_purchases', 'D5', C, 'Add-on purchases'],
  ['subscriptions', 'D5', C, 'Clinic subscriptions'],
  ['subscription_invoices', 'D5', C, 'Clinic subscription invoices'],
  ['trial_engagement_messages', 'D1', '', 'Free-trial message ledger (which welcome/reminder/ended message was sent or why it was not, per-channel status, the email provider’s message id); holds ids and statuses only, failure text is stripped of addresses'],
  ['trial_feedback', 'D2', S, 'Clinic owner’s 1–5 satisfaction rating and optional free-text comment about the free trial'],
  ['subscription_plans', 'D1', '', 'Plan catalogue'],
  ['subscription_usage', 'D1', '', 'Plan usage counters'],
  ['tenant_payment_methods', 'D5', C, 'Tokenised clinic payment methods (brand, scheme, last four only)'],
  ['tenant_usage_limit_overrides', 'D1', '', 'Per-tenant limit overrides'],
  ['resource_price_catalog', 'D1', '', 'Add-on price catalogue'],
  ['resource_price_packages', 'D1', '', 'Add-on price packages (quantity tiers)'],
  ['resource_price_change_events', 'D1', '', 'Price catalogue history'],
  ['staff_commissions', 'D5', S, 'Staff commission accounting'],
  // ── Campaigns / notifications / messaging ───────────────────────────────
  ['campaigns', 'D1', '', 'Campaign definitions'],
  ['campaign_runs', 'D1', '', 'Campaign runs'],
  ['campaign_recipients', 'D2', P, 'Per-recipient campaign delivery; email and failure text'],
  ['outbox_jobs', 'D8', '', 'Outbox of side-effects to dispatch'],
  ['notification_logs', 'D2,D8', P, 'WhatsApp / notification delivery log'],
  ['notification_preferences', 'D2', 'patient,staff', 'Channel preferences'],
  ['notification_rules', 'D1', '', 'Notification rules'],
  ['notification_templates', 'D1', '', 'Notification templates'],
  ['scheduled_notifications', 'D2', P, 'Queued reminders; variables hold recipient details'],
  ['in_app_notifications', 'D2', S, 'Staff inbox'],
  ['admin_notifications', 'D1', '', 'Platform operator notices'],
  ['email_logs', 'D2,D8', P, 'Email delivery log; metadata stores the template variables'],
  ['email_suppressions', 'D2', P, 'Suppressed email addresses'],
  ['conversations', 'D2,D4', P, 'Patient conversation threads'],
  ['conversation_participants', 'D2', 'patient,staff', 'Thread participants'],
  ['messages', 'D2,D4', P, 'Conversation messages'],
  ['message_attachments', 'D4', P, 'Message attachments'],
  ['message_status_logs', 'D8', '', 'Message delivery status'],
  ['handover_requests', 'D2', P, 'AI to human handover requests'],
  ['whatsapp_accounts', 'D6', C, 'WhatsApp Business account tokens'],
  ['whatsapp_contacts', 'D2', P, 'WhatsApp contacts'],
  ['whatsapp_templates', 'D1', '', 'WhatsApp message templates'],
  ['whatsapp_template_bulk_jobs', 'D1', '', 'Library bulk-submit run per WABA; counters and status only, no patient data'],
  ['whatsapp_template_bulk_job_items', 'D1', '', 'One catalog entry of a bulk run: outcome and Meta error code, no patient data'],
  ['whatsapp_template_create_calls', 'D1', '', 'Ledger of Meta template-create calls per WABA, used for the hourly budget'],
  ['whatsapp_webhooks', 'D2,D8', P, 'Raw inbound WhatsApp webhook events'],
  // ── CRM / patient record ────────────────────────────────────────────────
  ['customers', 'D2,D3,D4', P, 'The patient record: identity, contact, national ID, chronic-disease intake'],
  ['customer_addresses', 'D2', P, 'Patient addresses'],
  ['customer_profiles', 'D4', P, 'Medical history, allergies, blood type, emergency contact'],
  ['customer_notes', 'D4', P, 'Staff notes on a patient'],
  ['customer_files', 'D4', P, 'Patient documents (objects in storage)'],
  ['customer_reviews', 'D2', P, 'Patient reviews'],
  ['visit_feedback', 'D2', P, 'Quick-reply answer to a post-visit review request (private to the clinic)'],
  ['review_reports', 'D1', '', "A clinic staff member's report of a review on their clinic (spec 022)"],
  ['customer_segments', 'D1', '', 'Segment definitions'],
  ['customer_tag_relations', 'D2', P, 'Tags applied to a patient'],
  ['customer_tags', 'D1', '', 'Tag definitions'],
  ['clinical_encounters', 'D4', P, 'Clinical encounters'],
  ['clinical_entries', 'D4', P, 'Clinical entries (diagnosis, prescription, results, ...)'],
  ['clinical_entry_revisions', 'D4', P, 'Clinical entry revision history'],
  ['file_uploads', 'D4', 'patient,staff', 'Uploaded file metadata'],
  ['staff_ratings', 'D2', P, 'Patient ratings of staff; comment is free text'],
  // ── Integrations / webhooks ─────────────────────────────────────────────
  ['integration_connections', 'D6', C, 'Encrypted connections to a clinic PMS'],
  ['integration_conflicts', 'D2', P, 'Sync conflicts between systems'],
  ['integration_id_map', 'D2', P, 'External id mapping'],
  ['integration_idempotency_keys', 'D1', '', 'Idempotency keys'],
  ['integration_import_items', 'D2', P, 'Excel import rows'],
  ['integration_import_jobs', 'D2', P, 'Excel import jobs'],
  ['integration_inbound_events', 'D2', P, 'Inbound partner events'],
  ['integration_oauth_states', 'D6', C, 'OAuth state values'],
  ['integration_staff_provisioning', 'D2', S, 'Staff provisioning from a PMS'],
  ['integration_sync_jobs', 'D1', '', 'Sync job bookkeeping'],
  ['integration_webhook_endpoints', 'D6', C, 'Inbound partner endpoints and secrets'],
  ['webhook_endpoints', 'D6', C, 'Outbound webhook endpoints and secrets'],
  ['webhook_deliveries', 'D2,D8', P, 'Outbound webhook delivery payloads'],
  ['webhook_logs', 'D8', '', 'Webhook log'],
  // ── Services / staff / branches / tenant ────────────────────────────────
  ['services', 'D1', '', 'Clinic service catalogue'],
  ['service_categories', 'D1', '', 'Service categories'],
  ['service_prices', 'D1', '', 'Service prices'],
  ['service_resources', 'D1', '', 'Service resources'],
  ['specialties', 'D0', '', 'Specialty lookup'],
  ['staff_profiles', 'D2', S, 'Staff profiles'],
  ['staff_schedules', 'D1', '', 'Staff schedules'],
  ['staff_service_categories', 'D1', '', 'Medical provider to classification mapping'],
  ['staff_services', 'D1', '', 'Staff to service mapping'],
  ['staff_specialties', 'D1', '', 'Staff to specialty mapping'],
  ['staff_targets', 'D2', S, 'Per-staff appointment / revenue goals for a calendar period; performance data about an individual, stores the acting user ids'],
  ['staff_time_off', 'D2', S, 'Staff time off'],
  ['working_hours', 'D1', '', 'Working hours'],
  ['branches', 'D1', '', 'Clinic branches'],
  ['branch_users', 'D2', S, 'Staff to branch assignment'],
  ['tenants', 'D1,D2', C, 'Clinic account and contact details'],
  ['tenant_settings', 'D1', '', 'Clinic settings'],
  ['tenant_specialties', 'D1', '', 'Clinic specialties'],
  ['tenant_targets', 'D1', '', 'Monthly clinic / branch appointment and revenue goals (numeric, no personal data)'],
  ['tenant_target_history', 'D1,D2', S, 'Append-only ledger of target changes; stores the acting staff user id'],
  ['tenant_approval_events', 'D1', '', 'Clinic approval history'],
  ['clinic_marketplace_listings', 'D1', '', 'Clinic marketplace listing profile and review status (spec 022)'],
  ['clinic_marketplace_listing_events', 'D1', '', 'Clinic marketplace listing decision history (spec 022)'],
  ['tracking_links', 'D1', '', 'Clinic campaign links: code, target and utm tags; no personal data (spec 022)'],
  ['attribution_visits', 'D8', '', 'Landings from campaign links: utm tags, relative path and a daily-rotating visitor hash; no IP, name or phone (spec 022)'],
  ['booking_attributions', 'D1', '', 'The campaign visit an appointment came from; no personal data (spec 022)'],
  ['tenant_verification_documents', 'D2', C, 'Clinic licence documents'],
  // ── Platform / support / sales ──────────────────────────────────────────
  ['feature_definitions', 'D1', '', 'Feature catalogue'],
  ['feature_dependencies', 'D1', '', 'Feature dependencies'],
  ['feature_flags', 'D1', '', 'Per-tenant feature flags'],
  ['feature_plans', 'D1', '', 'Feature to plan mapping'],
  ['system_settings', 'D1,D6', '', 'Platform settings; may hold secrets'],
  ['support_tickets', 'D2', 'staff,patient', 'Support tickets; free text can mention a patient'],
  ['contact_leads', 'D2', C, 'Website Contact Us enquiries from prospective clinics (name, email, phone, facility, free-text message); no tenant yet'],
  ['support_ticket_events', 'D2', 'staff,patient', 'Support ticket events'],
  ['sales_activities', 'D2', S, 'Sales staff activity'],
  ['sales_bonus_records', 'D5', S, 'Sales bonus accounting'],
  ['sales_clinic_assignments', 'D1', '', 'Sales assignment'],
  ['sales_target_revisions', 'D1', '', 'Sales target history'],
  ['sales_targets', 'D1', '', 'Sales targets'],
  ['workflows', 'D1', '', 'Workflow definitions'],
  ['workflow_runs', 'D2', P, 'Workflow runs; context carries the triggering record'],
  // ── NPHIES insurance integration (spec 020, T040) ───────────────────────
  // Classified by what a row CAN contain. Every one of these is "retain, no purge" (retention-policy.ts).
  ['nphies_payers', 'D1', '', 'Platform payer and TPA registry imported from the official list'],
  ['nphies_code_systems', 'D1', '', 'Versioned terminology (code system versions)'],
  ['nphies_codes', 'D1', '', 'Codes of an imported terminology version'],
  ['nphies_provider_profiles', 'D1', C, 'Clinic provider profile: licence, environment, activation evidence references'],
  ['nphies_provider_credentials', 'D6', C, 'Client certificate chain and private key, encrypted (enc:v1); public metadata beside them'],
  ['nphies_tenant_payers', 'D1', C, 'Payers a clinic transacts with, and the contract reference'],
  ['nphies_practitioner_identities', 'D2,D3', S, 'Practitioner licence and registration evidence reference for the NPHIES care team'],
  ['nphies_code_mappings', 'D1', C, 'Maps a clinic service to an imported NPHIES code'],
  ['insurance_coverages', 'D2,D3', P, 'Patient insurance coverage; the member id is encrypted (enc:v2) with a blind index'],
  ['nphies_messages', 'D2,D4', P, 'Ledger of NPHIES messages: identifiers, request hash, state; the claim identifier links a patient to an insurer'],
  ['nphies_exchange_evidence', 'D2,D3,D4', P, 'The exact bytes of each NPHIES message, encrypted; holds the full clinical and insurance content'],
  ['nphies_evidence_reencryptions', 'D2,D3,D4', P, 'Envelope-encrypted second copy of a legacy evidence body; same content class as nphies_exchange_evidence'],
  ['nphies_message_events', 'D7', '', 'Append-only history of a message: states, reason codes, actor ids'],
  ['nphies_poll_runs', 'D1', C, 'Polling run bookkeeping'],
  ['nphies_quarantine', 'D2,D4', P, 'Inbound messages that matched nothing, held for review; the summary is sanitized'],
  ['nphies_eligibility_checks', 'D2,D4', P, 'Eligibility check and its benefit summary'],
  ['nphies_authorizations', 'D2,D4', P, 'Prior authorization snapshot'],
  ['nphies_authorization_items', 'D4,D5', P, 'Lines of an authorization snapshot (service codes and amounts)'],
  ['nphies_authorization_item_links', 'D2', P, 'Links a line of a prior authorization to a service of an appointment (identifiers only)'],
  ['nphies_claims', 'D2,D4,D5', P, 'Claim snapshot; immutable once submitted'],
  ['nphies_claim_items', 'D4,D5', P, 'Lines of a claim snapshot (service codes, amounts, patient share collected)'],
  ['nphies_claim_diagnoses', 'D4', P, 'Diagnoses of a claim snapshot'],
  ['nphies_supporting_info', 'D4', P, 'Supporting information of a claim snapshot; can point at an attachment'],
  ['nphies_adjudications', 'D4,D5', P, 'Payer responses to authorizations and claims'],
  ['nphies_adjudication_items', 'D5', P, 'Adjudicated amounts per item and category'],
  ['nphies_communications', 'D4', P, 'Communication requests and replies about a claim or authorization'],
  ['nphies_payment_reconciliations', 'D5', C, 'Payer payment advice; never written to the payment ledger or treasury'],
  ['nphies_reconciliation_allocations', 'D5', C, 'Amounts of a payment advice allocated to claims'],
  ['nphies_payment_notices', 'D5', C, 'Payment notices sent after the bank receipt is confirmed'],
  // ── Lookups ─────────────────────────────────────────────────────────────
  ['cities', 'D0', '', 'City lookup'],
  ['countries', 'D0', '', 'Country lookup'],
  ['currencies', 'D0', '', 'Currency lookup'],
  ['languages', 'D0', '', 'Language lookup'],
  ['timezones', 'D0', '', 'Timezone lookup'],
];

const SUBJECTS = new Set<string>(['patient', 'staff', 'clinic', 'platform']);
const CLASSES = new Set<string>([
  'D0',
  'D1',
  'D2',
  'D3',
  'D4',
  'D5',
  'D6',
  'D7',
  'D8',
]);

function parse(row: Row): TableClassification {
  const [table, classes, subjects, purpose] = row;
  const cls = classes.split(',').map((c) => c.trim());
  const subj = subjects
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of cls)
    if (!CLASSES.has(c))
      throw new Error(`data-classification: bad class "${c}" for ${table}`);
  for (const s of subj)
    if (!SUBJECTS.has(s))
      throw new Error(`data-classification: bad subject "${s}" for ${table}`);
  return {
    table,
    classes: cls as DataClass[],
    subjects: subj as DataSubject[],
    purpose,
  };
}

export const DATA_CLASSIFICATION: readonly TableClassification[] =
  ROWS.map(parse);

const BY_TABLE = new Map(DATA_CLASSIFICATION.map((c) => [c.table, c]));

export function classifyTable(table: string): TableClassification | undefined {
  return BY_TABLE.get(table);
}

/** Tables that can hold any of the given classes. */
export function tablesHolding(...classes: DataClass[]): string[] {
  return DATA_CLASSIFICATION.filter((c) =>
    c.classes.some((k) => classes.includes(k)),
  ).map((c) => c.table);
}

/** The classes that must NEVER reach AI / WhatsApp / email unminimised (plan section 5). */
export const NEVER_EXTERNAL_BY_DEFAULT: readonly DataClass[] = [
  'D3',
  'D4',
  'D6',
];
