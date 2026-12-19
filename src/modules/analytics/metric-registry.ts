/**
 * Spec 014 (Clinic Platform Completion) — T022 (S6, FR-A002). The single
 * source of truth for every analytics figure's key, label, prose definition
 * and source query. "Every figure MUST have a single stated definition,
 * visible to the user, saying exactly what it counts and excludes; two
 * figures MUST NOT measure the same thing under different names" (FR-A002).
 *
 * Definitions here are NOT redefinitions — each one documents an existing,
 * already-computed figure (see `source`). Revenue in particular keeps
 * `AnalyticsAggregationService.sumBranchRevenue`'s exact definition (settled
 * `Payment` rows) rather than introducing a second one.
 */
export type MetricKey =
  | 'appointments.total'
  | 'appointments.completed'
  | 'appointments.cancelled'
  | 'appointments.no_show'
  | 'revenue.total'
  | 'customers.new'
  | 'ai.messages_count'
  | 'reviews.avg_rating'
  // ── Dashboard KPI snapshot (`GET /analytics/dashboard`) — the literal
  // `metric_key` strings DashboardMetricService/AnalyticsAggregationService
  // already emit (see `METRIC_KEY` in analytics.constants.ts). ALL-TIME,
  // tenant-wide figures — deliberately distinct keys from the period-scoped
  // ones above (same underlying concept, different scope), never conflated.
  | 'total_customers'
  | 'total_appointments'
  | 'total_revenue'
  | 'total_paid_payments'
  | 'active_conversations'
  | 'ai_messages'
  | 'ai_tokens_used'
  | 'total_no_shows'
  | 'bookings_platform'
  | 'bookings_whatsapp_bot'
  | 'bookings_manual'
  | 'bookings_public_ai'
  // ── T145/T146 (US11, FR-A003–FR-A014) — advanced analytics (F11). Every
  // figure the 9 new routes return.
  | 'trends.appointments_daily'
  | 'trends.sales'
  | 'sales.summary'
  | 'sales.by_doctor'
  | 'sales.by_service'
  | 'sales.unpaid'
  | 'trends.revenue_daily'
  | 'rates.cancellation'
  | 'rates.cancellation_by_patient'
  | 'rates.cancellation_by_clinic'
  | 'rates.no_show'
  | 'rates.completion'
  | 'retention.summary'
  | 'retention.repeat_distribution'
  | 'performance.services'
  | 'performance.staff'
  | 'performance.branches'
  | 'performance.channels'
  // ── Patient Journey plan (approved 2026-09-16). `GET /analytics/journey/
  // summary` and `/analytics/journey/breakdown` — figures over `queue_entries`
  // / `appointment_status_logs` / `scheduled_notifications`, never a second
  // definition of anything `AnalyticsAggregationService` already computes
  // (rates.no_show / rates.completion keep their existing definitions; only
  // their `source` gains a second caller below).
  | 'journey.booking_lead_time'
  | 'journey.arrival_offset'
  | 'journey.wait_for_call'
  | 'journey.call_to_start'
  | 'journey.wait_to_start'
  | 'journey.ready_delay'
  | 'journey.start_delay'
  | 'journey.consultation_duration'
  | 'journey.consultation_overrun'
  | 'journey.visit_time'
  | 'journey.queue_coverage'
  | 'journey.reminder_coverage'
  | 'journey.reminder_failure_rate'
  | 'journey.no_show_share_by_reminder'
  | 'journey.stage_counts'
  | 'journey.service_duration_suggestion'
  | 'journey.breakdown'
  // ── Advanced tab: staff + customer analytics (`people/`).
  | 'staff.distribution'
  | 'staff.clients'
  | 'staff.activity'
  | 'customers.active'
  | 'customers.engaged'
  | 'customers.booking_rate'
  | 'customers.tags'
  // ── Financial Management (spec 018): the Financial tab. The wording is the
  // one in docs/FINANCIAL-RULES.md; Collected Revenue is `revenue.total` (the
  // same figure — one definition, never two names).
  | 'finance.gross_sales'
  | 'finance.discounts'
  | 'finance.net_sales'
  | 'finance.non_visit_sales'
  | 'finance.gross_collections'
  | 'finance.refunds'
  | 'finance.outstanding_receivables'
  | 'finance.operating_expenses'
  | 'finance.doctor_compensation'
  | 'finance.operating_profit'
  | 'finance.net_cash_flow';

export interface MetricDefinition {
  key: MetricKey;
  /** Short, user-facing name (e.g. a dashboard card title). */
  label: string;
  /** Full prose: what it counts AND what it excludes (FR-A002). */
  definition: string;
  /** Where this figure is actually computed — the one place its logic lives. */
  source: string;
  /** Arabic label and definition (the Financial tab is bilingual; older entries are English only). */
  ar?: { label: string; definition: string };
}

export const METRIC_REGISTRY: Record<MetricKey, MetricDefinition> = {
  'appointments.total': {
    key: 'appointments.total',
    label: 'Total appointments',
    definition:
      'Every appointment booked in the period, regardless of its outcome — includes cancelled and no-show appointments, not only completed ones.',
    source: 'AnalyticsAggregationService.countBranchAppointments',
  },
  'appointments.completed': {
    key: 'appointments.completed',
    label: 'Completed appointments',
    definition:
      'Appointments whose status reached COMPLETED in the period. Excludes cancelled, no-show, and appointments still pending/confirmed.',
    source:
      'AnalyticsAggregationService.computeDailyMetrics (status = COMPLETED)',
  },
  'appointments.cancelled': {
    key: 'appointments.cancelled',
    label: 'Cancelled appointments',
    definition:
      'Appointments whose status reached CANCELLED in the period, regardless of who cancelled them (staff or patient — see `AppointmentActionOrigin`, T019).',
    source:
      'AnalyticsAggregationService.computeDailyMetrics (status = CANCELLED)',
  },
  'appointments.no_show': {
    key: 'appointments.no_show',
    label: 'No-shows',
    definition:
      'Appointments whose status reached NO_SHOW in the period — the patient neither attended nor cancelled in advance.',
    source:
      'AnalyticsAggregationService.computeDailyMetrics (status = NO_SHOW)',
  },
  'revenue.total': {
    key: 'revenue.total',
    label: 'Collected revenue (net of refunds)',
    definition:
      'Collected revenue in the period = gross collections − refunds. Gross collections: every captured clinic payment (PAID, PARTIALLY_REFUNDED or REFUNDED; purpose BOOKING/MANUAL) at its full amount, on the day it was paid (`paid_at`; a legacy payment with no `paid_at` counts on its `created_at`). Refunds: every refund COMPLETED in the period, dated by the day it completed — never by the day of the original payment, so a refund in a later period never changes an earlier one and a period can be negative. Pending and failed payments and failed refunds are never counted. Gross of gateway/platform fees. Summed in ONE reporting currency (see `GET /analytics/currency`) — other currencies are excluded, never added in. A payment belongs to its own branch, else to the branch of the appointment it pays for. Never derived from `Appointment.total_amount` (a booking price, not money received).',
    source: 'collected-revenue.sql (queryCollectedRevenueNet / queryCollectedRevenueTotals)',
    ar: {
      label: 'الإيراد المحصَّل (بعد خصم المبالغ المستردة)',
      definition:
        'الإيراد المحصَّل في الفترة = إجمالي التحصيلات − المبالغ المستردة. إجمالي التحصيلات: كل دفعة مقبوضة للعيادة (مدفوعة أو مستردة جزئيًا أو كليًا؛ الغرض حجز أو يدوية) بقيمتها الكاملة في يوم دفعها. المبالغ المستردة: كل استرداد اكتمل في الفترة، ويُنسب إلى يوم اكتماله لا إلى يوم الدفعة الأصلية؛ لذلك لا يغيّر استرداد لاحق فترةً سابقة، وقد تكون قيمة الفترة سالبة. لا تُحتسب الدفعات المعلّقة أو الفاشلة ولا الاستردادات الفاشلة. تُجمع بعملة تقرير واحدة؛ تُستبعد العملات الأخرى ولا تُحوَّل.',
    },
  },
  'customers.new': {
    key: 'customers.new',
    label: 'New customers',
    definition:
      'Customers whose record was first created in the period, tenant-wide.',
    source:
      'AnalyticsAggregationService.computeDailyMetrics (customers.created_at)',
  },
  'ai.messages_count': {
    key: 'ai.messages_count',
    label: 'AI messages',
    definition:
      'AI conversation messages attributed to the branch in the period.',
    source: 'AnalyticsAggregationService.countBranchAiMessages',
  },
  'reviews.avg_rating': {
    key: 'reviews.avg_rating',
    label: 'Average rating',
    definition:
      'Mean of all customer review ratings (1-5) submitted in the period. Null when no reviews were submitted — never rendered as 0.',
    source: 'AnalyticsAggregationService.avgRating / avgStaffRating',
  },

  // ─────────────────── Dashboard KPI snapshot (all-time) ──────────────────── //
  total_customers: {
    key: 'total_customers',
    label: 'Total customers (all time)',
    definition:
      'Every customer record that exists for the tenant right now, with no date bound — NOT the same figure as "New customers" (customers.new), which is period-scoped. Tenant-wide only; never shown per branch.',
    source:
      'AnalyticsAggregationService.computeDashboardKpis (customers.count)',
  },
  total_appointments: {
    key: 'total_appointments',
    label: 'Total appointments (all time)',
    definition:
      'Every appointment ever booked for the tenant, any status, with no date bound — the all-time counterpart of "Total appointments" (appointments.total), which is period- and branch-scoped.',
    source:
      'AnalyticsAggregationService.computeDashboardKpis (appointments.count)',
  },
  total_revenue: {
    key: 'total_revenue',
    label: 'Total collected revenue (all time)',
    definition:
      'Collected revenue for the tenant with no date bound — the all-time counterpart of "Collected revenue (net of refunds)" (revenue.total), same rule: every captured clinic payment minus every completed refund, in the reporting currency only. Recomputed hourly (snapshot).',
    source: 'AnalyticsAggregationService.sumTenantRevenue (no range)',
  },
  total_paid_payments: {
    key: 'total_paid_payments',
    label: 'Total paid payments (all time)',
    definition:
      'Count of collected clinic payments (PAID or PARTIALLY_REFUNDED, purpose BOOKING/MANUAL) for the tenant, any currency, with no date bound. A payment count, not a revenue amount; fully refunded, pending and failed payments are excluded.',
    source: 'AnalyticsAggregationService.computeDashboardKpis (payments.count)',
  },
  active_conversations: {
    key: 'active_conversations',
    label: 'Active conversations',
    definition: `Conversations with a message within the last ${1} week (ACTIVE_CONVERSATION_WINDOW_DAYS), as of now — a rolling snapshot, not period-filterable.`,
    source:
      'AnalyticsAggregationService.computeDashboardKpis (conversations.active)',
  },
  ai_messages: {
    key: 'ai_messages',
    label: 'AI messages (all time)',
    definition:
      'Every AI message for the tenant, with no date bound and INCLUDING messages with no branch attribution — the all-time, tenant-wide counterpart of "AI messages" (ai.messages_count), which is period- and branch-scoped and excludes branchless messages.',
    source:
      'AnalyticsAggregationService.computeDashboardKpis (aiMessages.count)',
  },
  ai_tokens_used: {
    key: 'ai_tokens_used',
    label: 'AI tokens used (all time)',
    definition:
      'Every AI token the clinic paid for (prompt + completion + embedding, as the AI provider reported them), from the usage ledger, with no date bound. The public booking assistant is paid by ZiyaraTech and is not included.',
    source: 'AnalyticsAggregationService.sumAiTokens',
  },
  total_no_shows: {
    key: 'total_no_shows',
    label: 'Total no-shows (all time)',
    definition:
      'Count of appointments whose CURRENT status is NO_SHOW, with no date bound — the all-time counterpart of "No-shows" (appointments.no_show).',
    source:
      'AnalyticsAggregationService.computeDashboardKpis (appointments.no_show.count)',
  },
  bookings_platform: {
    key: 'bookings_platform',
    label: 'Bookings — Platform (all time)',
    definition:
      'All-time appointment count with `source = PLATFORM`, no date bound.',
    source: 'AnalyticsAggregationService.countTenantBookingsBySource',
  },
  bookings_whatsapp_bot: {
    key: 'bookings_whatsapp_bot',
    label: 'Bookings — WhatsApp bot (all time)',
    definition:
      'All-time appointment count with `source = WHATSAPP_BOT`, no date bound.',
    source: 'AnalyticsAggregationService.countTenantBookingsBySource',
  },
  bookings_manual: {
    key: 'bookings_manual',
    label: 'Bookings — Manual (all time)',
    definition:
      'All-time appointment count with `source = MANUAL`, no date bound.',
    source: 'AnalyticsAggregationService.countTenantBookingsBySource',
  },
  bookings_public_ai: {
    key: 'bookings_public_ai',
    label: 'Bookings — Public AI (all time)',
    definition:
      'All-time appointment count with `source = PUBLIC_AI`, no date bound.',
    source: 'AnalyticsAggregationService.countTenantBookingsBySource',
  },

  // ───────────────── Advanced analytics (F11, T145/T146) ─────────────────── //
  'trends.appointments_daily': {
    key: 'trends.appointments_daily',
    label: 'Appointment volume trend',
    definition:
      'Appointment counts (total/completed/cancelled/no-show) bucketed by calendar day in the clinic reporting timezone (`GET /analytics/currency` → `timezone`), for every day in the requested [from, to] range and the requested branch (or the whole clinic) — never a fixed row count. Fixes R13: the previous UI read the last N *rows* of the per-branch daily report table, which silently mixed branches for a multi-branch clinic.',
    source: 'AnalyticsAggregationService.appointmentsTrend',
  },
  'trends.sales': {
    key: 'trends.sales',
    label: 'Sales trend',
    definition:
      'SALES (value sold, not money collected): one row per visit COMPLETED with a positive price in the Sales ledger (`consultation_sales`), valued at the price approved at booking (`appointments.total_amount` — the offer price when an offer was active, never re-priced when an offer later expires or the catalogue price changes). Bucketed by the clinic-local day, ISO week (Monday) or month of completion (`recognized_at`). Independent of payment: unpaid, partly paid, cash and Tap sales count the same. Cancelled, no-show and not-yet-completed bookings are not sales. Exactly one row per visit (unique index). Reported with salesCount, average, `collected` (money collected in the window, see revenue.total), `unpaid` (remaining balance of the window’s sales) and the previous period. Sales in other currencies are listed in a visible exclusion notice, never added in. NET SALES (sales − refunds/discounts) is not computed yet.',
    source:
      'ConsultationSalesService.trend / totals / unpaid / collected (AdvancedAnalyticsService.salesTrend)',
  },
  'sales.summary': {
    key: 'sales.summary',
    label: 'Sales summary (today / week / month)',
    definition:
      'The dashboard headline: Sales (see trends.sales) for TODAY, THIS WEEK (Monday to today) and THIS MONTH (the 1st to today) in the clinic timezone, each with salesCount, paidConsultations (sales fully collected), average, `collected` (Revenue in that span), the remaining UNPAID balance of that span’s sales, and the same span one period earlier with the % change. Same ledger calls as trends.sales, so it equals Analytics for the same dates and branch.',
    source: 'AdvancedAnalyticsService.salesSummary',
  },
  'sales.by_doctor': {
    key: 'sales.by_doctor',
    label: 'Revenue by doctor',
    definition:
      'Sales (see trends.sales) grouped by the provider of the visit, with the sales count and share of the total; rows add up to trends.sales. Visits with no provider fall in one unnamed row.',
    source:
      'ConsultationSalesService.byStaff (AdvancedAnalyticsService.salesBreakdown)',
  },
  'sales.by_service': {
    key: 'sales.by_service',
    label: 'Revenue by service',
    definition:
      'Sales (see trends.sales) grouped by service. A visit with several services is split across them in proportion to each line price snapshot, so the rows add up to trends.sales (within one cent of rounding); the count is the number of sales that include the service.',
    source:
      'ConsultationSalesService.byService (AdvancedAnalyticsService.salesBreakdown)',
  },
  'sales.unpaid': {
    key: 'sales.unpaid',
    label: 'Unpaid completed visits',
    definition:
      'Remaining balance of the window’s sales: for every sale not fully collected, sale value − money collected for that visit (net of refunds). Insured visits are excluded (settled outside the counter). Never part of any Sales figure.',
    source: 'ConsultationSalesService.unpaid',
  },
  'trends.revenue_daily': {
    key: 'trends.revenue_daily',
    label: 'Revenue collected trend',
    definition:
      'COLLECTION, not Sales: collected revenue (revenue.total) bucketed by the clinic-local calendar day it happened (reporting timezone) — a payment on the day it was paid, a refund on the day it completed (so a day can be negative) — for every day in the requested range and branch, in the reporting currency. Payments in other currencies are counted in a visible exclusion notice, never added in.',
    source: 'AnalyticsAggregationService.revenueTrend',
  },
  'rates.cancellation': {
    key: 'rates.cancellation',
    label: 'Cancellation rate',
    definition:
      'Appointments whose status reached CANCELLED, as a proportion of appointments SCHEDULED TO OCCUR in the period (i.e. `start_at` within [from, to], any status) — not a proportion of completed appointments. Distinct from the no-show rate.',
    source: 'AnalyticsAggregationService.computeRates',
  },
  'rates.cancellation_by_patient': {
    key: 'rates.cancellation_by_patient',
    label: 'Cancellations — by patient',
    definition:
      'Of the cancelled appointments counted in rates.cancellation, the subset whose `AppointmentCancellation.origin = PATIENT` (T019/T020). A count, not a rate.',
    source: 'AnalyticsAggregationService.computeRates',
  },
  'rates.cancellation_by_clinic': {
    key: 'rates.cancellation_by_clinic',
    label: 'Cancellations — by clinic',
    definition:
      'Of the cancelled appointments counted in rates.cancellation, the subset whose `AppointmentCancellation.origin = STAFF`. A count, not a rate.',
    source: 'AnalyticsAggregationService.computeRates',
  },
  'rates.no_show': {
    key: 'rates.no_show',
    label: 'No-show rate',
    definition:
      'Appointments whose status reached NO_SHOW, as a proportion of appointments scheduled to occur in the period — the same definition applies wherever a no-show rate is shown (tenant-wide, per-staff, per-channel), only the grouping changes.',
    source:
      'AnalyticsAggregationService.computeRates / computeStaffPerformance / channelPerformance / journey.JourneyAggregationService (counts.noShowRate — same population, proven equal by a parity test)',
  },
  'rates.completion': {
    key: 'rates.completion',
    label: 'Completion rate',
    definition:
      'Appointments whose status reached COMPLETED, as a proportion of appointments scheduled to occur in the period — the same definition applies tenant-wide and per booking channel, only the grouping changes.',
    source:
      'AnalyticsAggregationService.computeRates / channelPerformance / journey.JourneyAggregationService (counts.completionRate — same population, proven equal by a parity test)',
  },
  'retention.summary': {
    key: 'retention.summary',
    label: 'Patient retention',
    definition:
      'Of the distinct patients with a COMPLETED appointment in the period immediately preceding the requested range (same length, immediately before `from`), the proportion who ALSO have a COMPLETED appointment in the requested range itself. Reported with no meaningful comparison when the prior period has no completed activity to measure retention against (reported as `empty`, never a 0% that reads as a real result).',
    source: 'AnalyticsAggregationService.computeRetention',
  },
  'retention.repeat_distribution': {
    key: 'retention.repeat_distribution',
    label: 'Repeat-visit distribution',
    definition:
      'Within the requested period only: how many distinct patients had exactly 1, exactly 2, or 3-or-more COMPLETED appointments. Buckets are mutually exclusive and every patient with at least one completed appointment falls in exactly one.',
    source: 'AnalyticsAggregationService.computeRetention',
  },
  'performance.services': {
    key: 'performance.services',
    label: 'Service performance',
    definition:
      'Per service, in the requested period/branch: how many times it was booked (one count per appointment line item — an appointment with two services counts once for each, ANY outcome including cancelled and no-show), and its booked LINE-ITEM PRICE summed (`appointment_services.price`) — the existing top-services definition (used by the monthly report), extended and paginated. This is deliberately NOT the settled-payment revenue definition (revenue.total): a single payment can cover several services on one appointment, so there is no sound way to split a settled payment across service lines without inventing a new allocation rule.',
    source:
      'AnalyticsAggregationService.servicePerformance (extends topServices)',
  },
  'performance.staff': {
    key: 'performance.staff',
    label: 'Staff performance',
    definition:
      'Per practitioner, in the requested period/branch: appointment counts (total/completed/cancelled/no-show), net collected revenue (revenue.total) attributed via the appointment they staffed, average review rating, and no-show rate (rates.no_show, grouped by staff). Only staff with at least one appointment in the window appear.',
    source: 'AnalyticsAggregationService.computeStaffPerformance',
  },
  'performance.branches': {
    key: 'performance.branches',
    label: 'Branch performance',
    definition:
      'Per branch, in the requested period: appointment count (by `start_at`) and Sales (trends.sales: fees collected in the period, by the instant they were paid, attributed to the visit’s branch) with the paid-consultation count — grouped by branch, so the rows add up to the Sales trend total (every Sales row carries its branch). A branch-restricted caller sees only their own branch(es), never a clinic-wide comparison.',
    source: 'AnalyticsAggregationService.branchPerformance',
  },
  'performance.channels': {
    key: 'performance.channels',
    label: 'Channel performance',
    definition:
      'Per `AppointmentSource` (PLATFORM / WHATSAPP_BOT / MANUAL / PUBLIC_AI), in the requested period/branch: appointment count, completion rate (rates.completion, grouped by channel) and Sales (trends.sales) of fees collected, by the channel the booking came from — rows add up to the Sales trend total. Every channel is listed even at zero, so a channel with no bookings is never silently omitted.',
    source: 'AnalyticsAggregationService.channelPerformance',
  },

  // ─────────────────────── Patient Journey (approved 2026-09-16) ─────────── //
  'journey.booking_lead_time': {
    key: 'journey.booking_lead_time',
    label: 'Booking lead time',
    definition:
      'Hours between when the appointment was created and its scheduled start, for every booked appointment in the period regardless of outcome. A lead time earlier than -60 minutes (a corrected/backfilled record) is excluded and counted separately; a small negative value within 1 minute of zero is treated as clock skew and clamped to 0.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.arrival_offset': {
    key: 'journey.arrival_offset',
    label: 'Arrival offset',
    definition:
      'Minutes between the scheduled start time and reception check-in (arrival and check-in are the same event in this system — there is no separate "arrival" timestamp). Negative means early. Only appointments that were checked in through the live queue are counted; a clinic that never uses the queue shows this as not tracked rather than 0.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.wait_for_call': {
    key: 'journey.wait_for_call',
    label: 'Wait for call',
    definition:
      'Minutes between check-in and being called by a doctor, from the live queue only. If the patient was skipped and recalled, this reflects the LAST call — the recall overwrites the earlier call time.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.call_to_start': {
    key: 'journey.call_to_start',
    label: 'Call to consultation start',
    definition:
      'Minutes between being called and the consultation actually starting, from the live queue only.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.wait_to_start': {
    key: 'journey.wait_to_start',
    label: 'Waiting time',
    definition:
      'Minutes between check-in and consultation start (the headline "how long did the patient wait" figure), from the live queue only. Covers every checked-in appointment that reached a consultation start, not only completed ones.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.ready_delay': {
    key: 'journey.ready_delay',
    label: 'Delay after ready',
    definition:
      'Minutes between consultation start and the LATER of the scheduled start time or check-in — the wait attributable to the clinic once the patient was actually available, excluding time the patient spent arriving early. From the live queue only.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.start_delay': {
    key: 'journey.start_delay',
    label: 'Start delay vs. scheduled time',
    definition:
      'Minutes between the scheduled start time and consultation start, from the live queue when available, else the first IN_PROGRESS status-log entry as a fallback for appointments where staff bypassed the queue. The response states how many came from each source.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.consultation_duration': {
    key: 'journey.consultation_duration',
    label: 'Consultation duration',
    definition:
      'Minutes of the actual consultation for COMPLETED appointments only — from the live queue (consultation start to completion) when a completed queue entry exists, else the status-log IN_PROGRESS-to-COMPLETED gap. Always one source per appointment, never a mix. A value under 1 minute or over 6 hours is excluded and counted separately.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.consultation_overrun': {
    key: 'journey.consultation_overrun',
    label: 'Consultation overrun',
    definition:
      "Consultation duration minus the appointment's own scheduled length (end minus start), for the same population as consultation duration. Positive means the consultation ran longer than booked.",
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.visit_time': {
    key: 'journey.visit_time',
    label: 'Total visit time',
    definition:
      'Minutes from check-in to consultation completion, from the live queue only, for appointments whose queue entry actually reached COMPLETED. This is NOT departure/checkout time — the platform records no checkout event.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.queue_coverage': {
    key: 'journey.queue_coverage',
    label: 'Queue coverage',
    definition:
      'Of completed appointments in the period, the proportion that went through the live queue at all. Every queue-derived wait figure on this page is suppressed as "not enough data" below 50% coverage, and reported as not tracked at 0% — a low number means the clinic mostly bypasses the queue, not that patients never wait.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.reminder_coverage': {
    key: 'journey.reminder_coverage',
    label: 'Reminder coverage',
    definition:
      'Of past, non-cancelled appointments, the proportion with at least one reminder message actually SENT before the scheduled start. Excludes appointments where reminders are disabled or no reminder rule/template is configured (those leave no row at all, counted separately as "not scheduled").',
    source: 'journey.JourneyAggregationService (buildReminderRowsQuery)',
  },
  'journey.reminder_failure_rate': {
    key: 'journey.reminder_failure_rate',
    label: 'Reminder failure rate',
    definition:
      'Of reminder messages that reached a terminal SENT or FAILED outcome, the proportion that failed (including a cancelled reminder that still carries a failure/skip reason). Pending and cancelled reminders are excluded from this rate, as are reminders withdrawn because the appointment changed or the template was switched off.',
    source: 'journey.JourneyAggregationService (buildReminderRowsQuery)',
  },
  'journey.no_show_share_by_reminder': {
    key: 'journey.no_show_share_by_reminder',
    label: 'No-show share, reminded vs. not reminded',
    definition:
      'Among appointments that reached COMPLETED or NO_SHOW, the no-show share computed separately for those that received a reminder and those that did not. This is an ASSOCIATION, not a causal claim — reminders are more likely to reach patients who were already going to attend, so a lower reminded no-show share does not by itself prove reminders reduce no-shows. Cancelled appointments are excluded from both groups. Shown as "not comparable" when either group has fewer than 30 appointments.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.stage_counts': {
    key: 'journey.stage_counts',
    label: 'Journey stage counts',
    definition:
      'How many of the period\'s appointments reached each journey stage (arrived, called, consultation started, completed). A stage count can be lower than an earlier one for reasons other than attrition — the queue can be bypassed entirely, so "arrived" only counts appointments checked in through the live queue.',
    source: 'journey.JourneyAggregationService (buildJourneyOverallQuery)',
  },
  'journey.service_duration_suggestion': {
    key: 'journey.service_duration_suggestion',
    label: 'Suggested service duration',
    definition:
      "For a single-service appointment, the 75th percentile of its actual consultation duration, rounded up to the nearest 5 minutes and clamped to 5-480 minutes, compared against the service's configured duration. Shown only for an active service with at least 20 timed consultations, at least 50% consultation-timing coverage, and a difference from the configured duration of at least 5 minutes or 15%, whichever is larger. Multi-service and zero-service appointments are excluded and counted separately (they cannot be attributed to one service's duration).",
    source:
      'journey.JourneyAggregationService (buildJourneyDimensionQuery, dimension="service")',
  },
  'journey.breakdown': {
    key: 'journey.breakdown',
    label: 'Journey breakdown',
    definition:
      "The same wait/consultation/reminder figures as the summary, grouped by branch, practitioner, service, day of week or hour of day (local time, using the appointment's booked timezone, else the branch timezone, else UTC). A branch-restricted caller sees only their own branch. Multi-service and zero-service appointments are excluded from the service grouping only.",
    source: 'journey.JourneyAggregationService (buildJourneyDimensionQuery)',
  },
  'staff.distribution': {
    key: 'staff.distribution',
    label: 'Staff by role',
    definition:
      'Active (not deleted, not deactivated) users of the clinic, grouped by assigned role. A user who holds several roles is counted once under each role, so the role counts can add up to more than the total, which counts each user once. A user with no role is shown as unassigned. Pinned to the members of the selected branch. A current head-count — not a figure for the period.',
    source: 'people.PeopleAggregationService.staffByRole',
  },
  'staff.clients': {
    key: 'staff.clients',
    label: 'Clients per staff member',
    definition:
      'Distinct customers across the appointments counted for that practitioner in the period (any status, by appointment start time — the same appointments as performance.staff). A customer seen twice counts once.',
    source: 'people.PeopleAggregationService.staffClients',
  },
  'staff.activity': {
    key: 'staff.activity',
    label: 'Staff activity',
    definition:
      'Actions a user performed in the period that the Activity page lists (its allow-list, never a second one), counted from the audit log by the acting user. Shown only to callers who hold audit.read. System actions with no acting user are not attributed to anyone. With a branch selected, only actions stamped with that branch are counted.',
    source: 'people.PeopleAggregationService.staffActivity',
  },
  'customers.active': {
    key: 'customers.active',
    label: 'Active customers',
    definition:
      'Distinct customers (not deleted) with at least one non-cancelled appointment starting in the period; branch-scoped when a branch is selected. Compared with the immediately preceding period of equal length.',
    source: 'people.PeopleAggregationService.customerPeriod',
  },
  'customers.engaged': {
    key: 'customers.engaged',
    label: 'Engaged customers',
    definition:
      'Distinct customers (not deleted) who sent at least one message to the clinic in the period (WhatsApp / chat); with a branch selected, only messages in conversations of that branch. Compared with the immediately preceding period of equal length.',
    source: 'people.PeopleAggregationService.customerPeriod',
  },
  'customers.booking_rate': {
    key: 'customers.booking_rate',
    label: 'Customer booking rate',
    definition:
      'Active customers divided by all customers (not deleted) — the share of the customer base that booked in the period. The new-customer booking rate is the share of customers created in the period that also booked in it. Clinic-wide only: customers belong to the clinic, not a branch.',
    source: 'people.PeopleAnalyticsService.customersOverview',
  },
  'customers.tags': {
    key: 'customers.tags',
    label: 'Customers by tag',
    definition:
      'Customers (not deleted) currently carrying each tag. A customer with several tags is counted under each; customers with no tag are reported separately. A snapshot of current tagging — tags keep no history, so it does not depend on the period. Clinic-wide only.',
    source: 'people.PeopleAggregationService.tagDistribution',
  },
  // ── Financial Management (spec 018) — docs/FINANCIAL-RULES.md ────────────────
  'finance.gross_sales': {
    key: 'finance.gross_sales',
    label: 'Gross sales',
    definition:
      'The pre-discount value of the sales recognised in the period. A completed visit counts its pre-promotion value (its sale value when there was no promotion) on the day the visit was completed; an issued manual (non-visit) invoice counts its subtotal on its issue date; voiding an issued manual invoice posts the negative on the void date. Refunds do not reduce it. One reporting currency; other currencies are excluded and disclosed.',
    source: 'ConsultationSalesService.salesTotals (sales-figures.sql)',
    ar: {
      label: 'إجمالي المبيعات',
      definition:
        'قيمة المبيعات المعترف بها في الفترة قبل أي خصم. الزيارة المكتملة تُحتسب بقيمتها قبل العرض الترويجي (أو قيمة بيعها إن لم يكن هناك عرض) في يوم اكتمالها؛ والفاتورة اليدوية المُصدَرة (غير المرتبطة بزيارة) تُحتسب بإجماليها قبل الخصم في تاريخ إصدارها؛ وإلغاء فاتورة يدوية مُصدَرة يُسجَّل بقيمة سالبة في تاريخ الإلغاء. لا تُخصم منها المبالغ المستردة. بعملة تقرير واحدة؛ تُستبعد العملات الأخرى مع الإفصاح عنها.',
    },
  },
  'finance.discounts': {
    key: 'finance.discounts',
    label: 'Discounts',
    definition:
      'Gross sales − net sales: for visits the promotion discount (pre-promotion value − sale value), plus the discounts on issued manual invoices that are not linked to a visit. A visit invoice’s discount is never added again — it is the promotion discount already counted. Not affected by refunds.',
    source: 'ConsultationSalesService.salesTotals (sales-figures.sql)',
    ar: {
      label: 'الخصومات',
      definition:
        'إجمالي المبيعات − صافي المبيعات: لزيارات العيادة هو خصم العرض الترويجي (القيمة قبل العرض − قيمة البيع)، مضافًا إليه خصومات الفواتير اليدوية المُصدَرة غير المرتبطة بزيارة. لا يُحتسب خصم فاتورة الزيارة مرة ثانية لأنه خصم العرض نفسه. لا تتأثر بالمبالغ المستردة.',
    },
  },
  'finance.net_sales': {
    key: 'finance.net_sales',
    label: 'Net sales',
    definition:
      'Gross sales − discounts: the value actually sold in the period, dated like gross sales. Not reduced by refunds — a refund is its own figure (Refunds).',
    source: 'ConsultationSalesService.salesTotals (sales-figures.sql)',
    ar: {
      label: 'صافي المبيعات',
      definition:
        'إجمالي المبيعات − الخصومات: القيمة المباعة فعليًا في الفترة، بنفس تواريخ إجمالي المبيعات. لا تنقص بسبب المبالغ المستردة؛ فالاسترداد رقم مستقل (المبالغ المستردة).',
    },
  },
  'finance.non_visit_sales': {
    key: 'finance.non_visit_sales',
    label: 'Non-visit sales (manual invoices)',
    definition:
      'The net value of issued manual invoices that are not linked to a visit, on their issue date; a void posts the negative on the void date. Already included in net sales — shown so a clinic can see how much of its sales did not come from visits.',
    source: 'ConsultationSalesService.salesTotals (sales-figures.sql)',
    ar: {
      label: 'مبيعات خارج الزيارات (الفواتير اليدوية)',
      definition:
        'صافي قيمة الفواتير اليدوية المُصدَرة غير المرتبطة بزيارة في تاريخ إصدارها، والإلغاء يُسجَّل بقيمة سالبة في تاريخه. محتسبة أصلًا ضمن صافي المبيعات، وتُعرض لبيان حصة المبيعات التي لم تأتِ من الزيارات.',
    },
  },
  'finance.gross_collections': {
    key: 'finance.gross_collections',
    label: 'Gross collections',
    definition:
      'The sum of every captured clinic payment (paid, partially refunded or refunded) in the period, on the day it was paid, before any refund. Supporting figure for collected revenue.',
    source: 'collected-revenue.sql (queryCollectedRevenueTotals)',
    ar: {
      label: 'إجمالي التحصيلات',
      definition:
        'مجموع كل دفعة مقبوضة للعيادة (مدفوعة أو مستردة جزئيًا أو كليًا) في الفترة، في يوم دفعها وقبل أي استرداد. رقم مساند للإيراد المحصَّل.',
    },
  },
  'finance.refunds': {
    key: 'finance.refunds',
    label: 'Refunds',
    definition:
      'The sum of refunds completed in the period on clinic payments, on the day each completed, split three ways. A sales refund gives back the value of a recognised sale (the invoice was fully paid, or the payment has no invoice); a collection reversal returns money while the invoice was not fully paid, so the amount stays owed; every other refund is a prepayment refund (no recognised sale). All three reduce collected revenue; only sales refunds reduce operating profit and compensation. The class is fixed when the refund completes.',
    source: 'collected-revenue.sql (queryCollectedRevenueTotals, classifyRefund)',
    ar: {
      label: 'المبالغ المستردة',
      definition:
        'مجموع الاستردادات المكتملة في الفترة على دفعات العيادة، في يوم اكتمال كل منها، مقسّمة إلى ثلاثة أنواع. استرداد مبيعات: يعيد قيمة بيع معترف بها (كانت الفاتورة مسدَّدة بالكامل أو الدفعة بلا فاتورة)؛ عكس تحصيل: يعيد مالًا بينما الفاتورة غير مسدَّدة بالكامل فيبقى المبلغ مستحقًا؛ وأي استرداد آخر هو استرداد دفعة مقدّمة (لا بيع معترف به). تخفّض الأنواع الثلاثة الإيراد المحصَّل، لكن استرداد المبيعات وحده يخفّض الربح التشغيلي والعمولات. يتحدد النوع عند اكتمال الاسترداد.',
    },
  },
  'finance.outstanding_receivables': {
    key: 'finance.outstanding_receivables',
    label: 'Outstanding receivables',
    definition:
      'What patients still owe on issued, non-void, non-insurance invoices as of the end of the window: the invoice total minus credits minus what was paid net of money returned, never below zero. A refund completed on an invoice that was not fully paid returns money (the amount is owed again); one completed on a fully paid invoice is a credit. Aged by issue date.',
    source: 'payments/invoice-queries receivablesAsOf / receivableBuckets (stored invoices.balance_due, written by syncInvoiceBalance)',
    ar: {
      label: 'المستحقات القائمة',
      definition:
        'ما لا يزال المرضى مدينين به على الفواتير المُصدَرة غير الملغاة وغير التأمينية حتى نهاية الفترة: إجمالي الفاتورة − الأرصدة الدائنة − ما سُدِّد صافيًا بعد المبالغ المُعادة، ولا يقل عن صفر. الاسترداد المكتمل على فاتورة غير مسدَّدة بالكامل يعيد مالًا (فيعود المبلغ مستحقًا)، وعلى فاتورة مسدَّدة بالكامل هو رصيد دائن. تُصنَّف بالأعمار حسب تاريخ الإصدار.',
    },
  },
  'finance.operating_expenses': {
    key: 'finance.operating_expenses',
    label: 'Operating expenses',
    definition:
      'The sum of posted expenses (an allocated share per branch) minus reversals and credits, by the date incurred. Excludes doctor compensation and transfers between the clinic’s own accounts; includes one system expense per payout for payment-processing fees.',
    source: 'ExpenseQueryService.totals — available with the expenses release',
    ar: {
      label: 'المصروفات التشغيلية',
      definition:
        'مجموع المصروفات المرحَّلة (حصة موزَّعة لكل فرع) مطروحًا منها العكوس والأرصدة الدائنة، حسب تاريخ الاستحقاق. لا تشمل عمولات الأطباء ولا التحويلات بين حسابات العيادة؛ وتشمل مصروفًا نظاميًا واحدًا لكل تحويل مدفوعات عن رسوم معالجة الدفع.',
    },
  },
  'finance.doctor_compensation': {
    key: 'finance.doctor_compensation',
    label: 'Doctor compensation',
    definition:
      'Doctors’ earned compensation plus adjustments (periodic, minimum top-ups, manual, refund deductions), on the visit completion date and each adjustment’s own date. A sales refund deducts the matching share of what the visit earned, capped at what the line earned.',
    source: 'CompensationLedger.totals — available with the compensation release',
    ar: {
      label: 'مستحقات الأطباء',
      definition:
        'ما استحقه الأطباء من عمولات مضافًا إليه التسويات (الدورية، وتكملة الحد الأدنى، واليدوية، وخصومات الاسترداد)، في تاريخ اكتمال الزيارة وفي تاريخ كل تسوية. يخصم استرداد المبيعات الحصة المقابلة مما استحقته الزيارة، بحد أقصى ما استحقه البند.',
    },
  },
  'finance.operating_profit': {
    key: 'finance.operating_profit',
    label: 'Operating profit',
    definition:
      'Net sales − sales refunds − operating expenses − doctor compensation, on accrual dates. Collection reversals and prepayment refunds are excluded (the value is still owed or was never a sale). Shown only when expenses and compensation are tracked.',
    source: 'FinancialAnalyticsService.summary (composition only)',
    ar: {
      label: 'الربح التشغيلي',
      definition:
        'صافي المبيعات − استردادات المبيعات − المصروفات التشغيلية − مستحقات الأطباء، حسب تواريخ الاستحقاق. تُستبعد استردادات عكس التحصيل والدفعات المقدّمة (لأن القيمة لا تزال مستحقة أو لم تكن بيعًا). يُعرض فقط عند تتبّع المصروفات والمستحقات.',
    },
  },
  'finance.net_cash_flow': {
    key: 'finance.net_cash_flow',
    label: 'Net cash flow',
    definition:
      'Treasury inflows − outflows on the movement date, excluding transfers between the clinic’s own accounts (shown on their own line). Refunds paid are outflows on the refund date. Before the treasury go-live it is “not tracked”, never zero.',
    source: 'TreasuryQueryService.balances / cashFlow — available with the treasury release',
    ar: {
      label: 'صافي التدفق النقدي',
      definition:
        'تدفقات الخزينة الداخلة − الخارجة في تاريخ الحركة، باستثناء التحويلات بين حسابات العيادة نفسها (تُعرض في سطر مستقل). المبالغ المستردة المدفوعة تدفقات خارجة في تاريخ الاسترداد. قبل تشغيل الخزينة يظهر “غير متتبَّع” وليس صفرًا.',
    },
  },
};

export const METRIC_KEYS = Object.keys(METRIC_REGISTRY) as MetricKey[];

/**
 * The Financial summary's metric keys → their registry entry. Collected revenue
 * is `revenue.total`: the same figure under ONE definition, never two names.
 */
export const FINANCE_METRIC_REGISTRY_KEY = {
  grossSales: 'finance.gross_sales',
  discounts: 'finance.discounts',
  netSales: 'finance.net_sales',
  nonVisitSales: 'finance.non_visit_sales',
  grossCollections: 'finance.gross_collections',
  refunds: 'finance.refunds',
  collectedRevenue: 'revenue.total',
  outstandingReceivables: 'finance.outstanding_receivables',
  operatingExpenses: 'finance.operating_expenses',
  doctorCompensation: 'finance.doctor_compensation',
  operatingProfit: 'finance.operating_profit',
  netCashFlow: 'finance.net_cash_flow',
} as const satisfies Record<string, MetricKey>;
