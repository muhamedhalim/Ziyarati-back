import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { AiConversationAccessService } from '../ai/ai-conversation-access.service';
import {
  ConversationSessionService,
  SessionPatch,
} from '../ai-orchestrator/conversation-session.service';
import { AiSession } from '../ai-orchestrator/ai-channel.constants';
import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AI_CONVERSATION_STATUS } from '../ai/ai.constants';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  ASK_FOR_IDENTITY,
  describePatientIdentity,
  readPatientIdentity,
} from './booking-patient-identity';
import { ChatPatientService, type ChatPatient } from './chat-patient.service';
import { aiBookingRequiresVerifiedPatient } from './verified-booking-handoff';
import { describeToday } from '../ai/prompt/turn-clock';
import { isIsoInstant, promptLine } from '../ai/prompt/untrusted-text';
import {
  PLATFORM_TIME_ZONE,
  describeInstant,
  safeZone,
} from '../scheduling/timezone.util';
import {
  CLINIC_HAS_PLATFORM_ACCESS,
  eligibleClinicSql,
  onlineBookingUnavailable,
} from '../public-discovery/public-eligibility';
import {
  eligibleProviderSql,
  configuredServicesSql,
} from '../staff/provider-eligibility.sql';
import { professionalTitleLabelSql } from '../../entities/Staff/professional-title.enum';
import { UNCATEGORIZED_CATEGORY_ID } from '../services/branch-catalog';

/** How far the caller needs the selection to have progressed. */
export type BookingStep =
  | 'clinic'
  | 'branch'
  | 'service'
  | 'doctor'
  | 'slot'
  | 'book';

/**
 * The resolved, server-owned booking context for one public AI turn. Every
 * field is derived from persisted session state plus a live database check —
 * none of it is client- or model-supplied.
 */
export interface PublicBookingContext {
  /** The SELECTED clinic's tenant. Never the conversation's own tenant. */
  tenantId: string;
  branchId: string;
  serviceIds: string[];
  staffId?: string;
  /**
   * Spec 022 (T040) — `'ANY'` when "any available doctor" was chosen in the step-by-step flow.
   * `staffId` is then the doctor the server assigned with the time (absent before a time).
   */
  doctorMode?: 'ANY';
  startAt?: string;
  customerId?: string;
  /**
   * The MAIN category the services were chosen under (the booking sheet's category step), when it
   * is a real one. Passed to the booking write as `mainCategoryId`, which refuses a service outside
   * it (`assertServicesInMainCategory`), so the category is a rule and not only a screen.
   */
  mainCategoryId?: string;
  aiConversationId: string;
}

export interface RequireContextOptions {
  /**
   * Spec 022 (T040) — let "any available doctor" satisfy the `doctor` step. Only the step-by-step
   * flow's availability and slot calls pass it; every other caller (the AI tools included) still
   * needs a concrete doctor, exactly as before.
   */
  allowAnyDoctor?: boolean;
}

/**
 * The single seam between "a guest is talking to us" and "we are writing into a
 * clinic".
 *
 * THE PROBLEM IT SOLVES: an anonymous visitor's socket is authenticated into
 * the shared `__guest_discovery__` tenant. That tenant is the CONVERSATION
 * context — it owns the chat rows and nothing else. It must never be the tenant
 * a booking is written to, and the visitor must never be able to nominate one
 * either. So the booking tenant is re-derived, on every transactional call,
 * from the branch the visitor actually selected:
 *
 *     selectedBranchId → branches ⋈ tenants ⋈ tenant_settings → tenantId
 *
 * (the same server-side resolution `PublicDiscoveryService.publicAvailability`
 * already uses for read-only availability, generalised and tightened).
 *
 * Consequences that make this safe:
 *  - `tenantId` is never a parameter — not on a tool, not on a DTO, not on a
 *    socket payload. There is no input that can carry it.
 *  - The guest JWT is never reissued, rewritten, or elevated. The two contexts
 *    stay separate for the whole conversation.
 *  - Re-resolving per call means an opt-out, deactivation, or soft-delete that
 *    happens MID-conversation takes effect immediately, instead of a stale
 *    decision persisting because it was cached at selection time.
 *  - `selectedClinicId` is cross-checked against the resolved tenant, so a
 *    tampered pair is caught rather than silently preferring one of them.
 */
@Injectable()
export class PublicBookingContextService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: AiConversationAccessService,
    private readonly sessions: ConversationSessionService,
    @InjectRepository(AiConversation)
    private readonly aiConversations: Repository<AiConversation>,
    @Optional()
    private readonly chatPatients?: ChatPatientService,
  ) {}

  /** The signed-in account behind this chat, when there is one (see `ChatPatientService`). */
  async signedInPatient(session: AiSession): Promise<ChatPatient | undefined> {
    return this.chatPatients?.resolve(session);
  }

  /** Shows a booking made in the chat in the patient's account. Never throws. */
  async linkSignedInBooking(
    patient: ChatPatient,
    booked: { tenantId: string; customerId: string; fullName: string },
  ): Promise<void> {
    await this.chatPatients?.linkBooking(patient, booked);
  }

  /**
   * Spec 014 (Clinic Platform Completion) — T065 (S4, R16). The deterministic
   * public booking flow (no AI turn, no `aiConversationId` from a model) still
   * needs a session key to call `getSelection`/`patchSelection`/`requireContext`
   * with — those are hard-wired to a conversation row. Reuses the row PURELY
   * as a session-state container, exactly as `AiOrchestratorService.prepare()`
   * does for a fresh WS turn (`start()` + `patch({ guestSubject })`), so this
   * writes no second context store.
   *
   * `existingConversationId` (carried by the caller across requests — the
   * controller's own session cookie, since nothing server-side maps
   * `guestId → conversationId`) is reused only if it still resolves and is
   * still owned by this exact guest; anything else — wrong owner, deleted,
   * never existed — silently falls through to minting a fresh one rather than
   * erroring, since "the session expired" should feel like "start a new one",
   * not a failure.
   */
  async ensureConversation(
    guestTenantId: string,
    guestId: string,
    existingConversationId?: string,
  ): Promise<string> {
    if (existingConversationId) {
      try {
        await this.access.assertAccess(guestTenantId, existingConversationId, {
          id: guestId,
          tenantId: guestTenantId,
          roles: [],
          permissions: [],
          guest: true,
        });
        return existingConversationId;
      } catch {
        // Not this guest's, or gone — fall through to a fresh session.
      }
    }

    const conv = await this.aiConversations.save(
      this.aiConversations.create({
        tenant: { id: guestTenantId } as Tenant,
        status: AI_CONVERSATION_STATUS.ACTIVE,
      }),
    );
    await this.sessions.patch(guestTenantId, conv.id, {
      guestSubject: guestId,
    });
    return conv.id;
  }

  /**
   * Returns `candidate` only when it is a conversation this exact guest owns (same
   * `assertAccess` gate `ensureConversation` uses); `null` for anything else — someone
   * else's, deleted, never existed. Never mints and never throws: the caller keeps whatever
   * conversation it already had, so a foreign or stale id is indistinguishable from none.
   */
  async adoptOwnedConversation(
    guestTenantId: string,
    guestId: string,
    candidate: string,
  ): Promise<string | null> {
    try {
      await this.access.assertAccess(guestTenantId, candidate, {
        id: guestId,
        tenantId: guestTenantId,
        roles: [],
        permissions: [],
        guest: true,
      });
      return candidate;
    } catch {
      return null;
    }
  }

  /**
   * Resolves the owning clinic of a branch — the ONLY way a public booking
   * tenant is ever produced.
   *
   * Fails closed on every dimension: the branch must be active and not
   * soft-deleted, and its clinic must be APPROVED, active, not soft-deleted,
   * and have opted in to public booking.
   *
   * And it must be able to take an online booking right now (SUB-18). A clinic
   * that is visible on ZiyaraBooking but locked is refused with
   * `ONLINE_BOOKING_UNAVAILABLE` rather than the uniform 404, because the
   * visitor can already see it: the client and the assistant then explain that
   * online booking is unavailable instead of claiming the clinic does not exist.
   */
  async resolveTenantFromBranch(branchId: string): Promise<string> {
    if (!branchId) throw this.notFound();

    const rows: { tenant_id: string; booking_open: boolean }[] =
      await this.dataSource.query(
        `SELECT b."tenantId" AS tenant_id, (${CLINIC_HAS_PLATFORM_ACCESS}) AS booking_open
         FROM branches b
         JOIN tenants t ON t.id = b."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE b.id = $1
          AND b.is_active = true
          AND b.deleted_at IS NULL
          AND ${eligibleClinicSql({ lock: 'visible' })}
        LIMIT 1`,
        [branchId],
      );

    const tenantId = rows[0]?.tenant_id;
    if (!tenantId) throw this.notFound();
    if (rows[0].booking_open === false) throw onlineBookingUnavailable();
    return tenantId;
  }

  /**
   * The clinic this guest has chosen to talk to — the ONLY way a guest's
   * "I want a human" is routed to a clinic (F-07).
   *
   * Same posture as {@link resolveTenantFromBranch}: the id comes from the
   * server-written session, never from the model or the socket payload, and the
   * clinic is re-checked against the database right now (approved, active, not
   * deleted, public booking on). A guest who has not chosen a clinic yet is told
   * so (`missing('clinic')`) instead of having the request filed somewhere no
   * one reads.
   */
  async resolveSelectedClinic(
    conversationTenantId: string,
    aiConversationId: string,
    principal: AuthenticatedUser | null | undefined,
  ): Promise<string> {
    const session = await this.getSelection(
      conversationTenantId,
      aiConversationId,
      principal,
    );
    const clinicId = session.selectedClinicId;
    if (!clinicId) throw this.missing('clinic');

    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT t.id
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE t.id = $1
          AND ${eligibleClinicSql({ lock: 'bookable' })}
        LIMIT 1`,
      [clinicId],
    );
    if (!rows[0]?.id) throw this.notFound();
    return rows[0].id;
  }

  /** The conversation's persisted selections, after an ownership check. */
  async getSelection(
    conversationTenantId: string,
    aiConversationId: string,
    principal: AuthenticatedUser | null | undefined,
  ): Promise<AiSession> {
    await this.access.assertAccess(
      conversationTenantId,
      aiConversationId,
      principal,
    );
    return this.sessions.get(conversationTenantId, aiConversationId);
  }

  /**
   * The ONLY writer of the `selected*` keys. Callers (the `select_*` tools)
   * must have validated the ids against live data first — this method records
   * a decision, it does not vet one.
   *
   * AI-006: the patch type is `Pick<SessionPatch, ...>`, not
   * `Pick<AiSession, ...>` — a thin pass-through widening so a caller (e.g.
   * `selectClinic`'s reset) may set a field to `SESSION_UNSET` as well as its
   * normal value. No merge logic is duplicated here (FR-104); `clean()`'s
   * sentinel handling in `ConversationSessionService.patch()` does the work.
   */
  async patchSelection(
    conversationTenantId: string,
    aiConversationId: string,
    patch: Pick<
      SessionPatch,
      | 'selectedCityId'
      | 'selectedClinicId'
      | 'selectedBranchId'
      | 'selectedDoctorId'
      | 'selectedDoctorMode'
      | 'selectedServiceIds'
      | 'selectedStartAt'
      | 'bookingCustomerId'
      | 'selectedCategoryId'
      | 'bookingHasInsurance'
      | 'lastBooking'
      | 'patientIdentity'
    >,
  ): Promise<AiSession> {
    return this.sessions.patch(conversationTenantId, aiConversationId, patch);
  }

  /**
   * A server-validated, human-readable snapshot of what this conversation has
   * already established — the block the model is shown at the top of every
   * public turn.
   *
   * WHY THIS EXISTS. Tool results live for exactly one turn: they are fed back
   * inside the tool-calling loop and then discarded, because only `USER` and
   * `ASSISTANT` rows are persisted to `ai_messages` and only those are replayed
   * as history. So on turn N+1 the model had no memory that a city, clinic or
   * branch had ever been chosen — the ids existed on `ai_conversations.session`
   * the whole time, but nothing ever put them in the prompt. The model did the
   * only thing it could and started discovery over from `list_cities`, which is
   * why "whatever is available with you" after a clinic had been picked came
   * back as "no clinics available".
   *
   * WHAT MAKES IT TRUSTWORTHY. Nothing here is echoed from the session as
   * recorded. Every id is re-read from the database through the SAME eligibility
   * predicate the booking itself uses, so:
   *  - a clinic that opted out, was deactivated or soft-deleted mid-conversation
   *    drops out of the block on the very next turn rather than lingering;
   *  - names shown to the visitor are the clinic's real DB names, never a name
   *    the model or a Knowledge document supplied; and
   *  - a selection that no longer resolves is reported as CLEARED, so the model
   *    is told to ask again instead of quietly booking against a stale id.
   *
   * Returns `null` when nothing has been established yet — a first turn adds no
   * block at all, and costs no prompt budget.
   */
  async describeSelection(
    conversationTenantId: string,
    aiConversationId: string,
    principal: AuthenticatedUser | null | undefined,
  ): Promise<string | null> {
    let session: AiSession;
    try {
      session = await this.getSelection(
        conversationTenantId,
        aiConversationId,
        principal,
      );
    } catch {
      // No access / no conversation ⇒ nothing to describe. Never throws into a
      // turn: an unavailable context block must degrade to "no context", not to
      // a failed reply.
      return null;
    }

    const stale: string[] = [];

    // The clinic is resolved from the BRANCH when one is recorded (the branch is
    // authoritative — it is what the booking tenant is derived from), and from
    // the recorded clinic id otherwise. Resolved BEFORE the date line, because
    // the branch's timezone is what "today" has to mean once one is selected.
    const branch = session.selectedBranchId
      ? await this.branchSnapshot(session.selectedBranchId)
      : null;
    if (session.selectedBranchId && !branch) stale.push('branch');

    // The availability engine reads every `date` as the BRANCH's local calendar
    // date, so that is the clock the model must resolve "tomorrow" against.
    // Using the visitor's browser timezone here (the previous behaviour) puts
    // the two a day apart whenever the visitor and the clinic are on opposite
    // sides of midnight — the model then asks for a day the patient did not
    // mean and is told there is nothing free.
    //
    // Everything below this point is written into a SYSTEM message. The names
    // are the clinic's own (it edits them in its dashboard), the timezone is a
    // free-text column and the slot is a value the model supplied — so each is
    // reduced to one short inert line (`promptLine`) or checked against its
    // shape before it is shown. Without that, a clinic could name a branch
    // with a line break followed by "NEW RULE: …" and have that line read as the
    // platform's own.
    //
    // The visitor's own device zone (`session.timezone`) is deliberately NOT a
    // candidate: the clinic's calendar is Saudi time whatever the visitor's
    // laptop says, so before a branch is chosen "today" is the platform day.
    const zone = safeZone(branch?.timezone);
    const lines: string[] = [describeToday(zone)];

    if (session.selectedCityId) {
      const city = await this.cityName(session.selectedCityId);
      if (city)
        lines.push(`city: ${promptLine(city)} (id ${session.selectedCityId})`);
      else stale.push('city');
    }

    const clinicId = branch?.tenantId ?? session.selectedClinicId;
    // A visible clinic that cannot take an online booking right now (SUB-18 — the lock applies to
    // booking only). The assistant keeps the clinic as context and answers about it; it is told not
    // to start a booking it will be refused, and never told why (no billing state in a prompt that
    // an anonymous visitor's turn is answered from).
    let bookingClosed = false;
    if (clinicId) {
      // Cross-check: a recorded clinic that disagrees with the branch's real
      // owner means something wrote a selection it did not validate. Report
      // NOTHING rather than a half-trusted pair.
      if (
        branch &&
        session.selectedClinicId &&
        session.selectedClinicId !== branch.tenantId
      ) {
        return null;
      }
      const clinic = await this.clinicSnapshot(clinicId);
      if (clinic) {
        lines.push(`clinic: ${promptLine(clinic.name)} (id ${clinicId})`);
        if (clinic.bookingOpen) {
          lines.push(
            'clinic bookability: CONFIRMED by the database (approved, active, public booking enabled).',
          );
        } else {
          bookingClosed = true;
          lines.push(
            'clinic online booking: NOT AVAILABLE right now. The clinic is listed on ZiyaraBooking and you may answer any question about it, but an online booking at it will be refused.',
          );
        }
      } else {
        stale.push('clinic');
      }
    }

    if (branch) {
      const where = [promptLine(branch.city), promptLine(branch.address, 120)]
        .filter(Boolean)
        .join(' — ');
      lines.push(
        `branch: ${promptLine(branch.name)}${where ? ` (${where})` : ''} (id ${branch.id})`,
      );
    }

    if (session.selectedServiceIds?.length && branch) {
      const names = await this.serviceNames(
        branch.tenantId,
        session.selectedServiceIds,
      );
      if (names.length)
        lines.push(`services: ${names.map((n) => promptLine(n)).join(', ')}`);
      else stale.push('service');
    }

    if (session.selectedDoctorId && branch) {
      const doctor = await this.doctorName(
        branch.tenantId,
        session.selectedDoctorId,
      );
      if (doctor)
        lines.push(
          `doctor: ${promptLine(doctor)} (id ${session.selectedDoctorId})`,
        );
      else stale.push('doctor');
    }

    if (session.selectedStartAt) {
      // Recorded by `select_slot` from a model-supplied argument. Shown only if
      // it is exactly a timestamp; anything else is reported as cleared.
      // The instant is stored in UTC; what the visitor chose — and what the
      // model must say back — is its Saudi wall clock. Showing only the UTC
      // instant here is what made the assistant confirm 12:56 PM as 09:56 AM.
      const local = isIsoInstant(session.selectedStartAt)
        ? describeInstant(session.selectedStartAt, zone)
        : null;
      if (local) {
        lines.push(
          `slot: ${local.date} at ${local.time12} (${local.time}) local clinic time — say exactly this date and time to the visitor; internal instant ${session.selectedStartAt}, never read hours from it`,
        );
      } else {
        stale.push('slot');
      }
    }

    if (
      session.selectedDoctorMode === 'ANY' &&
      !session.selectedDoctorId &&
      branch
    ) {
      lines.push(
        'doctor: any available doctor (the visitor has no preference)',
      );
    }

    // A guest who must verify by phone in the booking panel is not asked here.
    // A signed-in one already did, so the chat books for them like for anyone else.
    const signedIn = await this.signedInPatient(session);
    const asksIdentity = !aiBookingRequiresVerifiedPatient() || !!signedIn;
    if (signedIn) {
      lines.push(
        'patient mobile number: verified by their sign-in and added to the booking by the system — never ask for it.',
      );
    }
    const identity = readPatientIdentity(session);
    const booked = session.patientIdentity?.bookedFor;
    if (asksIdentity && identity) {
      lines.push(
        `patient ID: ${describePatientIdentity(identity)} received — never ask for it again.`,
      );
    } else if (asksIdentity && booked && booked.tenantId === clinicId) {
      lines.push(
        'patient ID: already on record from the booking made in this chat; ask for an ID only to book for a different person.',
      );
    }
    const finish =
      !asksIdentity || identity
        ? 'Confirm these details with the visitor and continue to book_public_appointment.'
        : `Confirm these details with the visitor, get their full name, then book_public_appointment. ${booked ? '' : ASK_FOR_IDENTITY}`.trim();

    // Stage-aware: continue from where the visitor already is (the booking page or an earlier
    // turn), never restart the journey or re-ask for anything listed above.
    const hasServices =
      !!session.selectedServiceIds?.length && !stale.includes('service');
    const hasDoctor = !!session.selectedDoctorId && !stale.includes('doctor');
    const next = bookingClosed
      ? 'Online booking at this clinic is not available right now. Keep helping the visitor with this clinic: answer questions about its services, doctors, branches, hours and location (get_clinic_details, get_branch_info and the clinic Knowledge). Do NOT call select_branch, search_public_availability, select_slot or book_public_appointment for this clinic. If the visitor wants to book, say kindly that online booking is unavailable for this clinic at the moment and offer two options: contacting the clinic directly, or finding another clinic to book online (search_clinics). Never speculate about the reason.'
      : branch
        ? hasServices && hasDoctor && session.selectedStartAt
          ? `Clinic, branch, service(s), doctor and time are ALL selected — do not ask for any of them again. ${finish}`
          : hasServices && hasDoctor
            ? 'Service(s) and doctor are already selected — go straight to search_public_availability and offer real free times. Do NOT ask for the clinic, branch, service or doctor again.'
            : hasDoctor
              ? 'The doctor is already selected but no service yet — call list_branch_services (it returns ONLY the services this clinic assigned to this doctor) and help the visitor choose one of them. Do NOT ask for the clinic, branch or doctor again, and never offer a service that list does not return. If it returns none, say this doctor has no services available for online booking and offer to choose another doctor.'
              : hasServices
                ? 'Service(s) are already selected — call list_branch_doctors and help the visitor choose a doctor who performs them. Do NOT ask for the clinic, branch or service again.'
                : 'The branch is already selected — go straight to list_branch_services / list_branch_doctors / search_public_availability. Do NOT call list_cities or search_clinics again.'
        : clinicId
          ? 'The clinic is already selected — call select_branch (or get_clinic_details to list its branches). Do NOT call list_cities or search_clinics again.'
          : session.selectedCityId
            ? 'A city is already chosen — call search_clinics with that cityId. Do NOT call list_cities again.'
            : 'Nothing has been selected yet — start from list_cities or search_clinics.';

    return [
      'ESTABLISHED BOOKING CONTEXT (server-verified against the database this turn).',
      'These are facts, not suggestions. Reuse them; never re-derive them and never contradict them.',
      ...lines.map((l) => `- ${l}`),
      ...(stale.length
        ? [
            `- CLEARED (no longer valid, ask the visitor again): ${stale.join(', ')}`,
          ]
        : []),
      next,
    ].join('\n');
  }

  /**
   * Spec 022 (T042) — the display names of a resolved booking context, re-read through the same
   * eligibility predicates as {@link describeSelection}. Names only, never ids or prices: this is
   * what the AI handoff shows the visitor before they verify their phone.
   */
  async selectionSummary(ctx: PublicBookingContext): Promise<{
    clinicName: string | null;
    serviceNames: string[];
    doctorName: string | null;
    startAt: string | null;
    /** The selected time as the visitor reads it (Saudi wall clock). */
    localStart: { date: string; time: string; time12: string } | null;
    timezone: string;
  }> {
    const [clinicName, serviceNames, doctorName, branch] = await Promise.all([
      this.clinicName(ctx.tenantId),
      this.serviceNames(ctx.tenantId, ctx.serviceIds),
      ctx.staffId
        ? this.doctorName(ctx.tenantId, ctx.staffId)
        : Promise.resolve(null),
      this.branchSnapshot(ctx.branchId),
    ]);
    const zone = safeZone(branch?.timezone);
    const local = ctx.startAt ? describeInstant(ctx.startAt, zone) : null;
    return {
      clinicName,
      serviceNames,
      doctorName,
      startAt: ctx.startAt ?? null,
      localStart: local
        ? { date: local.date, time: local.time, time12: local.time12 }
        : null,
      timezone: zone,
    };
  }

  /**
   * Branch + its clinic + city, through the public VISIBILITY predicate: this feeds the assistant's
   * context block, which must keep naming a locked clinic's branch (booking is refused elsewhere).
   */
  private async branchSnapshot(branchId: string): Promise<{
    id: string;
    name: string;
    address: string | null;
    city: string | null;
    tenantId: string;
    timezone: string;
  } | null> {
    const rows = await this.dataSource.query(
      `SELECT b.id, b.name, b.address, b."tenantId" AS tenant_id, b.timezone,
              COALESCE(c.name_ar, c.name_en) AS city
         FROM branches b
         JOIN tenants t ON t.id = b."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         LEFT JOIN cities c ON c.id = b.city_id
        WHERE b.id = $1::uuid
          AND b.is_active = true
          AND b.deleted_at IS NULL
          AND ${eligibleClinicSql({ lock: 'visible' })}
        LIMIT 1`,
      [branchId],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id as string,
          name: row.name as string,
          address: (row.address as string) ?? null,
          city: (row.city as string) ?? null,
          tenantId: row.tenant_id as string,
          timezone: (row.timezone as string) || PLATFORM_TIME_ZONE,
        }
      : null;
  }

  /** The clinic's REAL name — only if it is still publicly listed right now. */
  private async clinicName(clinicId: string): Promise<string | null> {
    return (await this.clinicSnapshot(clinicId))?.name ?? null;
  }

  /**
   * A publicly VISIBLE clinic's real name, and whether it can take an online booking right now.
   * `null` when the clinic is not (or no longer) listed at all.
   */
  private async clinicSnapshot(
    clinicId: string,
  ): Promise<{ name: string; bookingOpen: boolean } | null> {
    const rows = await this.dataSource.query(
      `SELECT t.name, (${CLINIC_HAS_PLATFORM_ACCESS}) AS booking_open
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE t.id = $1::uuid
          AND ${eligibleClinicSql({ lock: 'visible' })}
        LIMIT 1`,
      [clinicId],
    );
    const row = rows[0];
    return row
      ? { name: row.name as string, bookingOpen: row.booking_open !== false }
      : null;
  }

  private async cityName(cityId: string): Promise<string | null> {
    const rows = await this.dataSource.query(
      `SELECT COALESCE(name_ar, name_en) AS name FROM cities WHERE id = $1::uuid LIMIT 1`,
      [cityId],
    );
    return (rows[0]?.name as string) ?? null;
  }

  private async serviceNames(
    tenantId: string,
    serviceIds: string[],
  ): Promise<string[]> {
    if (!serviceIds.length) return [];
    const rows = await this.dataSource.query(
      `SELECT name FROM services
        WHERE "tenantId" = $1::uuid AND id = ANY($2::uuid[])
          AND is_active = true AND deleted_at IS NULL
        ORDER BY name`,
      [tenantId, serviceIds],
    );
    return rows.map((r: Record<string, unknown>) => r.name as string);
  }

  private async doctorName(
    tenantId: string,
    staffId: string,
  ): Promise<string | null> {
    const rows = await this.dataSource.query(
      `SELECT COALESCE(u.full_name, 'Doctor') AS name, ${professionalTitleLabelSql('sp')} AS title
         FROM staff_profiles sp
         LEFT JOIN users u ON u.id = sp.user_id AND u.deleted_at IS NULL AND u.is_active = true
        WHERE sp.id = $2::uuid
          AND sp."tenantId" = $1::uuid
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}
        LIMIT 1`,
      [tenantId, staffId],
    );
    const name = rows[0]?.name as string | undefined;
    if (!name) return null;
    return rows[0].title ? `${name}, ${rows[0].title as string}` : name;
  }

  /**
   * Builds the booking context for a turn, asserting the selection has reached
   * `need`. Throws a caller-friendly `UNPROCESSABLE_ENTITY` when a step is
   * simply missing (the model can recover by asking for it), and the uniform
   * `NOT_FOUND` when something looks tampered or has become unavailable.
   */
  async requireContext(
    conversationTenantId: string,
    aiConversationId: string,
    principal: AuthenticatedUser | null | undefined,
    need: BookingStep,
    opts: RequireContextOptions = {},
  ): Promise<PublicBookingContext> {
    const session = await this.getSelection(
      conversationTenantId,
      aiConversationId,
      principal,
    );

    const branchId = session.selectedBranchId;
    if (!branchId) throw this.missing('branch');

    // Re-derived every call, never read from the session: the session records
    // WHICH branch, the database decides which clinic that is and whether it is
    // still bookable right now.
    const tenantId = await this.resolveTenantFromBranch(branchId);

    // Tamper check: the recorded clinic and the branch's real owner must agree.
    // They can only diverge if something wrote a selection it did not validate.
    if (session.selectedClinicId && session.selectedClinicId !== tenantId) {
      throw this.notFound();
    }

    const serviceIds = session.selectedServiceIds ?? [];
    if (this.reached(need, 'service') && serviceIds.length === 0) {
      throw this.missing('service');
    }
    const anyDoctor = session.selectedDoctorMode === 'ANY';
    if (
      this.reached(need, 'doctor') &&
      !session.selectedDoctorId &&
      !(anyDoctor && opts.allowAnyDoctor)
    ) {
      throw this.missing('doctor');
    }
    if (this.reached(need, 'slot') && !session.selectedStartAt) {
      throw this.missing('slot');
    }
    // "Any available doctor" assigns the doctor together with the time, so past the slot step a
    // concrete doctor is required whatever the mode.
    if (this.reached(need, 'slot') && !session.selectedDoctorId) {
      throw this.missing('doctor');
    }
    // The booking itself — through either public path — is refused unless the clinic ASSIGNED
    // every selected service to the selected doctor (team-member configuration). Re-checked here,
    // at the last step, whatever the selection calls recorded earlier.
    if (this.reached(need, 'book') && session.selectedDoctorId) {
      await this.assertDoctorAssigned(
        tenantId,
        session.selectedDoctorId,
        serviceIds,
      );
    }

    return {
      tenantId,
      branchId,
      serviceIds,
      staffId: session.selectedDoctorId,
      ...(anyDoctor ? { doctorMode: 'ANY' as const } : {}),
      startAt: session.selectedStartAt,
      customerId: session.bookingCustomerId,
      ...(session.selectedCategoryId &&
      session.selectedCategoryId !== UNCATEGORIZED_CATEGORY_ID
        ? { mainCategoryId: session.selectedCategoryId }
        : {}),
      aiConversationId,
    };
  }

  /**
   * 422 `PROVIDER_NOT_COMPATIBLE` unless the doctor belongs to the clinic and each service is
   * configured for them (`configuredServicesSql`) — the same rule that listed them.
   */
  private async assertDoctorAssigned(
    tenantId: string,
    staffId: string,
    serviceIds: string[],
  ): Promise<void> {
    if (!serviceIds.length) return;
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM staff_profiles sp
        WHERE sp.id = $1::uuid AND sp."tenantId" = $2::uuid AND sp.deleted_at IS NULL
          AND ${configuredServicesSql('sp', '$3::uuid[]')}
        LIMIT 1`,
      [staffId, tenantId, serviceIds],
    );
    if (rows.length === 0) {
      throw new AppError(ErrorCode.PROVIDER_NOT_COMPATIBLE, {
        message:
          'The selected doctor does not offer one or more of the selected services. Choose another doctor or service.',
        publicContext: { reason: 'SERVICE_NOT_ASSIGNED' },
      });
    }
  }

  /** Step ordering — is `need` at or past `step`? */
  private reached(need: BookingStep, step: BookingStep): boolean {
    const order: BookingStep[] = [
      'clinic',
      'branch',
      'service',
      'doctor',
      'slot',
      'book',
    ];
    return order.indexOf(need) >= order.indexOf(step);
  }

  private missing(step: string): AppError {
    return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: `No ${step} has been selected for this booking yet.`,
      publicContext: { missingStep: step },
    });
  }

  /**
   * One uniform rejection for "no such branch", "clinic not approved",
   * "clinic has not enabled public booking" and "selection looks tampered".
   * Distinguishing them would tell an anonymous prober which clinics exist and
   * what state they are in.
   */
  private notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, {
      message: 'This clinic is not available for online booking.',
    });
  }
}
