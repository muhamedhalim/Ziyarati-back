import { AppointmentSource } from '../../../entities/enums';
import { toE164 } from '../../../common/utils/phone.util';
import { isIsoInstant } from '../prompt/untrusted-text';
import { safeZone } from '../../scheduling/timezone.util';
import { toolLocalAppointmentTimes, type ToolResult } from './ai-tool-args';
import { AI_PUBLIC_TOOL } from './ai-public-booking-tools.constants';
import { runAsBotActor } from '../../whatsapp/bot-actor-run';
import {
  branchSelectedPatch,
  clinicSelectedPatch,
  doctorSelectedPatch,
  servicesSelectedPatch,
} from '../../public-booking/public-booking-selection';
import {
  aiBookingRequiresVerifiedPatient,
  VERIFY_TO_CONFIRM,
} from '../../public-booking/verified-booking-handoff';
import {
  checkDoctorChoice,
  DRAFT_SLOT_REFUSAL,
  verifyDraftSlot,
} from '../../public-booking/booking-draft-rules';
import { AiToolHandlerBase, type AiToolRoute, type AiToolRoutes, type AiToolHandlerCore, type AiToolHandlerDeps, requirePublicContext } from './ai-tool-handler.base';
import type { AppointmentsService } from '../../appointment/appointment.service';
import type { AvailabilityService } from '../../scheduling/availability.service';
import type { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import type { PublicBookingContextService } from '../../public-booking/public-booking-context.service';
import type { WhatsappBotActorService } from '../../whatsapp/whatsapp-bot-actor.service';
import type { CustomerService } from '../../crm/customer.service';
import type { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import type { AiBookingPaymentLink } from './ai-tool-payment-link';
import type { ToolContext } from './ai-tool-dispatch.service';
import {
  classificationHint,
  providerFilterFromArgs,
} from './provider-filter-args';

// Moved verbatim out of `AiToolDispatchService` (Phase 4 / S-01). Behaviour is unchanged.



/** What this handler uses (audit P-05). */
export type PublicBookingToolDeps = AiToolHandlerCore &
  Pick<AiToolHandlerDeps, 'appointments' | 'availability' | 'bookingContext' | 'botActor' | 'customers' | 'discovery' | 'tenantContext' | 'paymentLink'>;
/** Shown to the model when a selected clinic is visible but not taking online bookings (SUB-18). */
export const ONLINE_BOOKING_GUIDANCE =
  'Online booking at this clinic is not available right now. Keep helping with this clinic (its services, doctors, branches, hours, location), but do not start a booking here: offer to contact the clinic directly or to find another clinic for online booking. Never speculate about the reason.';

export class PublicBookingToolHandler extends AiToolHandlerBase {
  private readonly appointments: AppointmentsService;
  private readonly availability: AvailabilityService;
  private readonly bookingContext: PublicBookingContextService;
  private readonly botActor: WhatsappBotActorService;
  private readonly customers: CustomerService;
  private readonly discovery: PublicDiscoveryService;
  private readonly tenantContext: TenantContextService;
  private readonly paymentLink: AiBookingPaymentLink;

  constructor(deps: PublicBookingToolDeps) {
    super(deps);
    this.appointments = deps.appointments;
    this.availability = deps.availability;
    this.bookingContext = deps.bookingContext;
    this.botActor = deps.botActor;
    this.customers = deps.customers;
    this.discovery = deps.discovery;
    this.tenantContext = deps.tenantContext;
    this.paymentLink = deps.paymentLink;
  }

  /** Resolves the booking context, turning a missing step into model-readable guidance. */
  requirePublicContext(ctx: ToolContext, need: 'branch' | 'doctor' | 'book') {
    return requirePublicContext(this.bookingContext, ctx, need);
  }

  /**
   * The public booking tools this handler runs (see `AiToolRoute`). Every
   * step but the booking itself is session state: `list_cities` used to write
   * no row at all, so a booking that dead-ended at the city step was invisible
   * to monitoring.
   */
  routes(): AiToolRoutes {
    const step = (
      run: AiToolRoute['run'],
    ): AiToolRoute => ({ sessionState: true, run });
    return {
      [AI_PUBLIC_TOOL.LIST_CITIES]: step(() => this.listCities()),
      [AI_PUBLIC_TOOL.SELECT_CLINIC]: step((ctx, args) =>
        this.selectClinic(ctx, args),
      ),
      [AI_PUBLIC_TOOL.SELECT_BRANCH]: step((ctx, args) =>
        this.selectBranch(ctx, args),
      ),
      [AI_PUBLIC_TOOL.LIST_BRANCH_SERVICES]: step((ctx) =>
        this.listBranchServices(ctx),
      ),
      [AI_PUBLIC_TOOL.LIST_BRANCH_DOCTORS]: step((ctx, args) =>
        this.listBranchDoctors(ctx, args),
      ),
      [AI_PUBLIC_TOOL.SELECT_SERVICE]: step((ctx, args) =>
        this.selectService(ctx, args),
      ),
      [AI_PUBLIC_TOOL.SELECT_DOCTOR]: step((ctx, args) =>
        this.selectDoctor(ctx, args),
      ),
      [AI_PUBLIC_TOOL.SELECT_SLOT]: step((ctx, args) =>
        this.selectSlot(ctx, args),
      ),
      [AI_PUBLIC_TOOL.BOOK_PUBLIC_APPOINTMENT]: {
        run: (ctx, args) => this.bookPublicAppointment(ctx, args),
      },
    };
  }
  /**
   * The cities that have bookable clinics — AND the counts that stop an empty
   * list from being read as an empty platform.
   *
   * `branches.city_id` is nullable, so a perfectly bookable clinic that never
   * recorded a city contributes no city here. The model used to receive a bare
   * `{ cities: [] }` and told the visitor "no clinics are available for public
   * booking", which is a claim this tool cannot support. It now reports what it
   * actually knows: how many bookable clinics exist, how many of them are not
   * placed in any city, and what to do next.
   */
  async listCities(): Promise<ToolResult> {
    const { cities, bookableClinics, clinicsWithoutCity } =
      await this.discovery.cityCoverage();

    const guidance =
      bookableClinics === 0
        ? 'No clinic has opted in to public booking. Say so plainly and offer a human handover.'
        : cities.length === 0
          ? 'Cities are not recorded for these clinics. Bookable clinics DO exist — call search_clinics with no arguments and offer them. Never tell the visitor there are no clinics.'
          : clinicsWithoutCity > 0
            ? 'Some bookable clinics have no city recorded. If the visitor does not want any of these cities, call search_clinics with no arguments to offer the rest.'
            : 'Ask which city, then pass its id to search_clinics as cityId.';

    return {
      success: true,
      cities,
      cityCount: cities.length,
      bookableClinics,
      clinicsWithoutCity,
      guidance,
    };
  }

  /**
   * Records the chosen clinic, and auto-selects its branch when there is only
   * one — a single-branch clinic should not make the visitor "choose" from a
   * list of one.
   */
  async selectClinic(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const clinicId = this.uuid(args.clinicId);
    if (!clinicId) return this.badId('clinicId', 'search_clinics');

    // Throws if the clinic is not publicly bookable — same check the booking
    // itself will make, so an ineligible clinic is rejected at selection time
    // rather than silently at the end.
    //
    // The bare "Clinic not found" it used to surface was true but unusable:
    // observed live, the model passed the CITY's uuid as `clinicId` (a
    // well-formed uuid, so the shape check could not catch it), read the
    // refusal as "this clinic does not exist", and escalated to a human rather
    // than re-reading the id from the search result it already had. The
    // rejection is unchanged — only what the model is told to do next.
    let detail: Awaited<ReturnType<typeof this.discovery.clinicDetail>>;
    try {
      detail = await this.discovery.clinicDetail(clinicId);
    } catch {
      return {
        success: false,
        error:
          'No bookable clinic has that id. It must be the `id` of one of the CLINIC objects search_clinics returned — not a city id, a branch id, or a name. Re-read it from that result and call select_clinic again; only report a problem to the visitor if the id you sent really was one of those clinic ids.',
      };
    }
    const branches = detail.branches;

    // FR-022: only a genuine re-selection (something was already chosen)
    // needs guidance — a visitor's very first clinic pick has nothing to
    // "re-select".
    const prior = await this.bookingContext.getSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      ctx.principal,
    );
    const hadPriorSelection = Boolean(
      prior.selectedDoctorId ||
      prior.selectedServiceIds?.length ||
      prior.selectedStartAt,
    );

    const only = branches.length === 1 ? branches[0] : undefined;
    const session = await this.bookingContext.patchSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      // AI-006: a new clinic invalidates every downstream choice (see
      // `public-booking-selection.ts` for why the reset uses SESSION_UNSET).
      clinicSelectedPatch(clinicId, only?.id),
    );

    // Owner decision 2026-12-09: a clinic that is visible but cannot take an online booking right
    // now is still SELECTED — it is the context the visitor is asking about — and the model is told
    // up front that a booking there will be refused, instead of discovering it mid-flow.
    // Never fails the selection: an unreadable status is reported as "unavailable" (fail closed for
    // booking), while the clinic itself stays selected as the conversation's context.
    const bookingAvailable = await this.discovery
      .isClinicBookingOpen(clinicId)
      .catch(() => false);

    return {
      success: true,
      clinic: detail.clinic,
      branches,
      branchAutoSelected: !!only,
      selectedBranch: only ?? null,
      onlineBooking: bookingAvailable ? 'available' : 'unavailable',
      ...(bookingAvailable
        ? {}
        : { onlineBookingGuidance: ONLINE_BOOKING_GUIDANCE }),
      ...(hadPriorSelection
        ? { reselectionGuidance: this.reselectionGuidance(session.language) }
        : {}),
    };
  }

  /**
   * FR-022: reaches the visitor through the assistant's reply, so it is
   * produced in the conversation's OWN language — never a fixed English
   * literal injected into an Arabic conversation. "Actionable" is asserted
   * on structure (resolves analysis finding G11): names exactly which
   * selections were cleared (service, doctor, time slot) and that they need
   * choosing again — an opaque failure or a bare "please try again" both
   * fail this. Contrast with T106/T114's machine-consumed codes: this text
   * is read by a person, not parsed by a client, so it carries no code.
   */
  reselectionGuidance(language?: string): string {
    if (language === 'ar') {
      return 'بما أنك اخترت عيادة جديدة، تم إلغاء اختيارك السابق للخدمة والطبيب والموعد. الرجاء اختيار الخدمة والطبيب والموعد مرة أخرى لهذه العيادة.';
    }
    return 'Since you switched clinics, your previous service, doctor, and time-slot selections were cleared. Please choose the service, doctor, and time slot again for this clinic.';
  }

  async selectBranch(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const branchId = this.uuid(args.branchId);
    if (!branchId) return this.badId('branchId', 'get_clinic_details');

    // Resolving the branch's owner IS the ownership check: if it does not
    // belong to the selected clinic, the ids disagree and we refuse.
    const owner = await this.bookingContext.resolveTenantFromBranch(branchId);
    const session = await this.bookingContext.getSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      ctx.principal,
    );
    if (session.selectedClinicId && session.selectedClinicId !== owner) {
      return {
        success: false,
        error: 'That branch does not belong to the selected clinic.',
      };
    }

    await this.bookingContext.patchSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      // F-21: doctors and services are branch-specific — a branch change
      // invalidates them.
      branchSelectedPatch(owner, branchId),
    );
    return { success: true, branchId };
  }

  /**
   * With a specific doctor already selected (e.g. the visitor came from that doctor's page),
   * only the services the clinic ASSIGNED to that doctor are returned — never every branch
   * service as a fallback — so the assistant can only offer what the booking would accept.
   */
  async listBranchServices(ctx: ToolContext): Promise<ToolResult> {
    const booking = await this.requirePublicContext(ctx, 'branch');
    const staffId = booking.doctorMode !== 'ANY' ? booking.staffId : undefined;
    const services = await this.discovery.listBranchServices(
      booking.tenantId,
      booking.branchId,
      staffId ? { staffId } : {},
    );
    const forModel = this.servicesForModel(services);
    if (!staffId) return { success: true, ...forModel };
    const scoped =
      services.length > 0
        ? 'These are ONLY the services assigned to the selected doctor. Offer only these for this doctor.'
        : 'The selected doctor has no services available for online booking at this branch. Say so plainly, do not offer other services under this doctor, and offer to choose another doctor (list_branch_doctors).';
    const priceGuidance = (forModel as { guidance?: unknown }).guidance;
    return {
      success: true,
      ...forModel,
      scopedToSelectedDoctor: true,
      guidance:
        typeof priceGuidance === 'string' && priceGuidance
          ? `${scoped} ${priceGuidance}`
          : scoped,
    };
  }

  async listBranchDoctors(
    ctx: ToolContext,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const booking = await this.requirePublicContext(ctx, 'branch');
    const filter = providerFilterFromArgs(args);
    const doctors = await this.discovery.listBranchDoctors(
      booking.tenantId,
      booking.branchId,
      { ...filter, serviceIds: booking.serviceIds, configuredOnly: true },
    );
    return {
      success: true,
      doctors,
      ...(await classificationHint(
        this.discovery,
        booking.tenantId,
        filter,
        doctors.length,
      )),
    };
  }

  async selectService(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const proposed = Array.isArray(args.serviceIds) ? args.serviceIds : [];
    const serviceIds = proposed
      .map((s) => this.uuid(s))
      .filter((s): s is string => !!s);
    if (serviceIds.length === 0 || serviceIds.length !== proposed.length) {
      return this.badId('Every serviceIds entry', 'list_branch_services');
    }

    const booking = await this.requirePublicContext(ctx, 'branch');
    const offered = await this.discovery.listBranchServices(
      booking.tenantId,
      booking.branchId,
      { serviceIds },
    );
    const offeredIds = new Set(offered.map((s) => s.id));

    const rejected = serviceIds.filter((id) => !offeredIds.has(id));
    if (rejected.length > 0) {
      return {
        success: false,
        error:
          'One or more of those services are not offered at the selected branch.',
        rejectedServiceIds: rejected,
      };
    }
    // D8: same bookability rule as the WhatsApp catalogue (and the REST flow).
    const unbookable = offered.filter((s) => s.bookable === false);
    if (unbookable.length > 0) {
      return {
        success: false,
        error:
          'One or more of those services cannot be booked online. Tell the patient why (unbookableReason) and offer another service or the clinic team.',
        unbookable: unbookable.map((s) => ({
          serviceId: s.id,
          name: s.name,
          unbookableReason: s.unbookableReason,
        })),
      };
    }

    const keepDoctor =
      !booking.staffId ||
      (
        await this.discovery.listBranchDoctors(
          booking.tenantId,
          booking.branchId,
          { serviceIds, configuredOnly: true },
        )
      ).some((d) => d.id === booking.staffId);

    await this.bookingContext.patchSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      servicesSelectedPatch(serviceIds, keepDoctor),
    );
    return {
      success: true,
      // The model must have the patient choose a doctor again.
      ...(keepDoctor ? {} : { doctorCleared: true }),
      services: offered.filter(
        (s) => offeredIds.has(s.id) && serviceIds.includes(s.id),
      ),
    };
  }

  async selectDoctor(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const staffId = this.uuid(args.staffId);
    if (!staffId) return this.badId('staffId', 'list_branch_doctors');

    const booking = await this.requirePublicContext(ctx, 'branch');
    // The shared rule (booking-draft-rules.ts, D8), as the step-by-step flow.
    const choice = await checkDoctorChoice(
      { discovery: this.discovery },
      booking.tenantId,
      booking.branchId,
      staffId,
      booking.serviceIds ?? [],
    );
    if (!choice.atBranch) {
      return {
        success: false,
        error:
          'That doctor is not available for online booking at the selected branch. Use an id from list_branch_doctors.',
      };
    }

    // Same rule as the step-by-step flow: services the doctor was not ASSIGNED are cleared,
    // never kept alongside a doctor who does not perform them.
    const keepServices = choice.performsServices;

    await this.bookingContext.patchSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      // F-21: the doctor's calendar differs, so a chosen time is stale.
      doctorSelectedPatch(staffId, keepServices),
    );
    return {
      success: true,
      staffId,
      ...(keepServices
        ? {}
        : {
            servicesCleared: true,
            guidance:
              'This doctor does not offer the previously selected service(s), so they were cleared. Tell the visitor, then call list_branch_services to offer the services of this doctor.',
          }),
    };
  }

  async selectSlot(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    // Strict shape, not `new Date()`: that parser accepts free text ("book me
    // at 5"), and this value is stored on the session and shown back to the
    // model in the pinned booking context.
    const startAt = this.str(args.startAt)?.trim();
    if (!isIsoInstant(startAt)) {
      return {
        success: false,
        error:
          'startAt must be the ISO-8601 timestamp exactly as returned by search_public_availability.',
      };
    }
    // Requires a doctor first: a time means nothing without whose calendar it is.
    const booking = await this.requirePublicContext(ctx, 'doctor');

    // Only a time the shared engine would OFFER is recorded. The model used to
    // be able to store any well-formed instant here (a time it made up, or one
    // taken since it was listed); the patient then gave their details and
    // only the final booking refused it. Same rule, same engine as the slot
    // list and the booking gate — re-checked again inside the booking itself.
    // The shared draft rule (booking-draft-rules.ts, D8).
    const check = await verifyDraftSlot(
      { discovery: this.discovery, availability: this.availability },
      booking.tenantId,
      {
        branchId: booking.branchId,
        staffId: booking.staffId!,
        serviceIds: booking.serviceIds,
        start: new Date(startAt!),
      },
    );
    if (
      !check.bookable &&
      check.refusal === DRAFT_SLOT_REFUSAL.SERVICE_NOT_BOOKABLE
    ) {
      return {
        success: false,
        errorCode: DRAFT_SLOT_REFUSAL.SERVICE_NOT_BOOKABLE,
        error:
          'The selected service can no longer be booked with this doctor at this branch.',
        guidance:
          'Do not record this time. Call list_branch_services and list_branch_doctors and let the visitor choose again.',
      };
    }
    if (!check.bookable) {
      return {
        success: false,
        errorCode: 'SLOT_NOT_AVAILABLE',
        error: `That time cannot be booked (${check.reasons.join('; ')}).`,
        guidance:
          'Do not record or confirm this time. Call search_public_availability and offer only the times it returns.',
      };
    }

    await this.bookingContext.patchSelection(
      ctx.tenantId,
      ctx.aiConversationId,
      {
        selectedStartAt: startAt,
      },
    );
    // Echo the choice back in clinic time so the very next sentence the model
    // writes cannot be built from the UTC hour of `startAt`.
    return {
      success: true,
      startAt,
      ...toolLocalAppointmentTimes(startAt, null, undefined),
    };
  }

  /**
   * Creates the appointment for an anonymous visitor.
   *
   * Takes NO resource ids — clinic, branch, service, doctor and time all come
   * from the validated session, so there is nothing here for a prompt injection
   * to redirect. Reuses `AppointmentsService.create` verbatim, which re-runs
   * every check (branch ⊂ clinic, service offered at branch, doctor works at
   * branch, slot free) transactionally, so a selection that has gone stale
   * during the conversation fails at commit rather than booking wrongly.
   */
  async bookPublicAppointment(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    // Spec 022 (T042) — marketplace guests confirm with a verified phone instead: hand the
    // complete selection to the booking sheet and book nothing here. Only the anonymous
    // marketplace widget (a guest principal) is affected; nothing else uses this tool.
    if (aiBookingRequiresVerifiedPatient() && ctx.principal?.guest === true) {
      const booking = await this.requirePublicContext(ctx, 'book');
      const selection = await this.bookingContext.selectionSummary(booking);
      return {
        success: false,
        outcome: VERIFY_TO_CONFIRM,
        selection,
        guidance:
          'Nothing is booked yet. The visitor now confirms this exact booking with their mobile number in the booking panel that has just opened. Tell them that, briefly; do not ask for their name or phone, and do not call book_public_appointment again.',
      };
    }

    const fullName = this.str(args.fullName);
    const rawPhone = this.str(args.phone);
    if (!fullName || !rawPhone) {
      return {
        success: false,
        error: 'fullName and phone are required to book.',
      };
    }
    // The model supplies this verbatim from the guest: hold it to the same
    // country-aware rule as every other phone entry point.
    const phone = toE164(rawPhone);
    if (!phone) {
      return {
        success: false,
        error:
          'That phone number is not valid. Ask the guest for their mobile number including the country code (e.g. +966512345678).',
      };
    }

    const booking = await this.requirePublicContext(ctx, 'book');
    const hasInsurance =
      typeof args.hasInsurance === 'boolean' ? args.hasInsurance : false;

    // Deterministic key on the SESSION-resolved values, so a retried turn books
    // at most once even though the model supplied no ids.
    const key = `public_book:${ctx.aiConversationId}:${booking.staffId}:${booking.startAt}`;

    return this.run(
      ctx,
      AI_PUBLIC_TOOL.BOOK_PUBLIC_APPOINTMENT,
      key,
      args,
      async () => {
        // Act as the SELECTED clinic's bot, in that clinic's tenant context — the
        // guest principal is never elevated and never leaves its own tenant.
        const appt = await runAsBotActor(this.botActor, this.tenantContext, booking.tenantId, async (bot) => {
          const customer = await this.customers.findOrCreateForBooking(
            booking.tenantId,
            {
              fullName,
              phone,
              email: this.str(args.email),
            },
          );

          // Bind the customer server-side so nothing later in this conversation
          // can retarget the booking at someone else's record.
          await this.bookingContext.patchSelection(
            ctx.tenantId,
            ctx.aiConversationId,
            {
              bookingCustomerId: customer.id,
            },
          );

          return this.appointments.create(booking.tenantId, bot.id, {
            branchId: booking.branchId,
            customerId: customer.id,
            staffId: booking.staffId!,
            startAt: booking.startAt!,
            serviceIds: booking.serviceIds,
            notes: this.str(args.notes),
            source: AppointmentSource.PUBLIC_AI,
            hasInsurance,
          });
        });

        const paymentLink = hasInsurance
          ? undefined
          : await this.paymentLink.maybeCreate(booking.tenantId, appt);

        return {
          appointmentId: appt.id,
          // `run()` replays THIS object verbatim on a retried turn, so it must
          // carry `success` — otherwise the replay hands the model a result with
          // no success flag and it cannot tell the booking worked.
          resultJson: {
            success: true,
            appointmentId: appt.id,
            tenantId: booking.tenantId,
            branchId: booking.branchId,
            status: appt.status,
            paymentStatus: appt.payment_status,
            hasInsurance,
          },
          toolResult: {
            success: true,
            appointmentId: appt.id,
            status: appt.status,
            paymentStatus: appt.payment_status,
            startAt: appt.start_at,
            endAt: appt.end_at,
            ...toolLocalAppointmentTimes(
              appt.start_at,
              appt.end_at,
              appt.branch?.timezone,
            ),
            totalAmount: appt.total_amount ?? null,
            currency: appt.currency,
            hasInsurance,
            // The booked branch's own IANA timezone — `findOne()` already
            // loads the `branch` relation, so this is free. A booking-capable
            // client (the ZiyaraTech Marketplace) needs this to label the
            // appointment time correctly; guessing the visitor's browser
            // timezone would be wrong whenever it differs from the clinic's.
            timezone: safeZone(appt.branch?.timezone),
            ...(paymentLink ? { paymentLink } : {}),
          },
        };
      },
      // AI-024: the resolved clinic tenant — set only where it differs
      // from ctx.tenantId (the conversation/discovery tenant), which for
      // every public booking it does.
      booking.tenantId,
    );
  }

}
