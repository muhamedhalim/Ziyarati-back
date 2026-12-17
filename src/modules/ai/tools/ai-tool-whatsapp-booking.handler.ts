import { AppointmentSource } from '../../../entities/enums';
import { PERMISSION } from '../../../rbac/rbac.constants';
import type { AiSession } from '../../ai-orchestrator/ai-channel.constants';
import {
  SESSION_UNSET,
  type SessionPatch,
} from '../../ai-orchestrator/conversation-session.service';
import type { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import { describeInstant, safeZone } from '../../scheduling/timezone.util';
import type { BranchWithCity } from '../../tenant/branch.service';
import { describeToday } from '../prompt/turn-clock';
import { isIsoInstant } from '../prompt/untrusted-text';
import { toolLocalAppointmentTimes, type ToolResult } from './ai-tool-args';
import type { AvailabilityToolHandler } from './ai-tool-availability.handler';
import {
  keepValidChoices,
  verifyDraftSlot,
} from '../../public-booking/booking-draft-rules';
import {
  ASK_FOR_IDENTITY,
  IDENTITY_NOT_SAVED_NOTE,
  describePatientIdentity,
  otherPhoneNote,
  readPatientIdentity,
} from '../../public-booking/booking-patient-identity';
import {
  moveWhatsappChat,
  whatsappChatPhone,
} from './whatsapp-booking/whatsapp-contact';
import { matchServicesByName } from './whatsapp-booking/service-name-match';
import type { ToolContext } from './ai-tool-dispatch.service';
import { AiToolHandlerBase, type AiToolRoute, type AiToolRoutes, type AiToolHandlerCore, type AiToolHandlerDeps } from './ai-tool-handler.base';
import type { AppointmentsService } from '../../appointment/appointment.service';
import type { AvailabilityService } from '../../scheduling/availability.service';
import type { BranchService } from '../../tenant/branch.service';
import type { TenantService } from '../../tenant/tenant.service';
import type { CustomerService } from '../../crm/customer.service';
import type { ConversationSessionService } from '../../ai-orchestrator/conversation-session.service';
import type { AiBookingPaymentLink } from './ai-tool-payment-link';
import { AI_WHATSAPP_BOOKING_TOOL } from './ai-whatsapp-booking-tools.constants';
import {
  BOOKING_STEP,
  BOOKING_STEP_COUNT,
  BOOKING_STEP_ORDER,
  UNCATEGORIZED_CATEGORY_ID,
  applySessionPatch,
  clearFromPatch,
  currentStep,
  draftFromSession,
  hasLiveReview,
  isBookingStep,
  missingPrerequisite,
  reviewKey,
  selectionPatch,
  startOverPatch,
  stepNumber,
  type BookingDraft,
  type BookingFacts,
  type BookingStep,
} from './whatsapp-booking/whatsapp-booking.state';

/**
 * A review stays confirmable this long. Patients on WhatsApp often answer
 * "yes" well after the five minutes cancel/move proposals get; the slot itself
 * is re-checked at booking whatever the age of the review.
 */
export const WHATSAPP_REVIEW_TTL_MS = 30 * 60 * 1000;

/** A booking made this recently answers a repeated "yes" instead of booking again. */
export const WHATSAPP_LAST_BOOKING_WINDOW_MS = 30 * 60 * 1000;

/** Options the pinned context block lists for the current step (ids cost tokens). */
const CONTEXT_MAX_OPTIONS = 8;

/**
 * How many of the clinic's branches the pinned block's branch roster names.
 * Above it the roster says how many more there are. Kept small: the whole
 * block is capped at `AI_PROMPT_BOOKING_CONTEXT_TOKENS` (default 600, cut
 * from the END), which is why the roster is the LAST line.
 */
const CONTEXT_MAX_BRANCHES = 8;

/** Service names listed back when the patient's words match none of them. */
const MAX_SERVICE_NAMES = 40;

/** Machine-readable outcomes the prompt and the tests rely on. */
export const WHATSAPP_BOOKING_ERROR = {
  STEP_OUT_OF_ORDER: 'STEP_OUT_OF_ORDER',
  INVALID_CHOICE: 'INVALID_CHOICE',
  SEVERAL_SERVICES_MATCH: 'SEVERAL_SERVICES_MATCH',
  SLOT_NOT_AVAILABLE: 'SLOT_NOT_AVAILABLE',
  SELECTION_NO_LONGER_VALID: 'SELECTION_NO_LONGER_VALID',
  REVIEW_REQUIRED: 'REVIEW_REQUIRED',
  AWAITING_PATIENT_CONFIRMATION: 'AWAITING_PATIENT_CONFIRMATION',
  PATIENT_NOT_IDENTIFIED: 'PATIENT_NOT_IDENTIFIED',
  BOOKING_FAILED: 'BOOKING_FAILED',
} as const;

type CatalogRow = Awaited<
  ReturnType<PublicDiscoveryService['listBranchBookableCatalog']>
>[number];

/** One choice the patient can make at a list step. `id` is what the select tool takes. */
export interface BookingOption {
  id: string;
  name: string;
  detail?: string;
}

/** The conversation's booking state, reconciled against the clinic's live branches. */
interface Loaded {
  tenantId: string;
  session: AiSession;
  draft: BookingDraft;
  facts: BookingFacts;
  /** This clinic's ACTIVE branches. */
  branches: BranchWithCity[];
  /** What the server filled in or kept by itself — told to the model, never asked. */
  notes: SettleNotes;
}

interface SettleNotes {
  /** Earlier choices that are still valid after the change. */
  kept?: string[];
  /** Steps with exactly one possible answer. */
  autoSelected?: Record<string, string>;
  /** The service the patient asked for is not bookable at the chosen branch. */
  serviceNotOfferedHere?: boolean;
}

const QUESTION: Record<BookingStep, string> = {
  CLINIC: 'This WhatsApp number books this clinic only.',
  LOCATION: 'Ask which city the patient is in (or to share their location).',
  BRANCH: 'Ask which branch they want.',
  CATEGORY: 'Ask which type of service (main category) they need.',
  SERVICE: 'Ask which service they need from this category.',
  DOCTOR: 'Ask which doctor they prefer.',
  SLOT: 'Ask which time suits them.',
  INSURANCE: 'Ask whether they will use health insurance for this visit (yes/no).',
  IDENTITY: 'Ask for their National ID or Iqama number (10 digits).',
  REVIEW: 'Show the booking summary and ask them to confirm.',
  CONFIRM: 'Wait for the patient to confirm the summary.',
};

const NEXT_ACTION: Record<BookingStep, string> = {
  CLINIC: 'locked to this clinic.',
  LOCATION: "ask the patient's city, then booking_set_location.",
  BRANCH: 'ask which branch, then booking_select_branch.',
  CATEGORY: 'ask which main category, then booking_select_category.',
  SERVICE: 'ask which service of that category, then booking_select_service.',
  DOCTOR: 'ask which doctor, then booking_select_doctor.',
  SLOT: 'get times with booking_get_options, then booking_select_slot.',
  INSURANCE: 'ask whether they will use health insurance, then booking_set_insurance.',
  IDENTITY:
    'ask for the National ID or Iqama number (10 digits; never a phone number). The server records it when they send it.',
  REVIEW: 'call booking_review and show the summary.',
  CONFIRM:
    'the summary was shown. If the patient now says yes, call booking_confirm; for a change, call the matching booking_select_* tool.',
};


/** What this handler uses (audit P-05). */
export type WhatsappBookingToolDeps = AiToolHandlerCore &
  Pick<AiToolHandlerDeps, 'appointments' | 'availability' | 'branches' | 'customers' | 'dataSource' | 'discovery' | 'sessions' | 'paymentLink' | 'tenants'>;
/**
 * The WhatsApp booking flow, enforced server-side.
 *
 * Mirrors the website ("Ziyara") assistant, whose `select_*` tools record each
 * choice on the conversation's server-side session after validating it against
 * live data, and whose booking tool takes no ids. On top of that, the ORDER is
 * enforced here (`whatsapp-booking.state.ts`): a step is accepted only once
 * every earlier step is complete, and the options for each step come only from
 * the database. The patient is never asked twice: a change keeps every other
 * choice that is still valid, a service named early is remembered, and a step
 * with one possible answer is filled in (`settle`).
 *
 *   1 clinic    — locked to the WhatsApp number's own clinic (`ctx.tenantId`)
 *   2 location  — only when the clinic's active branches span several cities
 *   3 branch    — this clinic's active branches (in the chosen city)
 *   4 category  — main categories with at least one bookable service there
 *   5 service   — that category's services at that branch
 *   6 doctor    — doctors at that branch CONFIGURED for that service
 *   7 slot      — the shared availability engine, re-verified on selection
 *   8 insurance — the patient's answer, persisted to their record at booking
 *   9 identity  — National ID / Iqama, captured by the server; skipped when the
 *                 patient's record already holds one
 *  10 review    — every choice re-validated live, then a confirmation issued
 *  11 confirm   — books through `AppointmentsService.create` (the one booking
 *                 path every channel uses) only after a LATER "yes"
 *
 * Every id the model passes is checked against the options this class would
 * itself offer at that step, so it cannot introduce another clinic's branch, a
 * service from another category, or a doctor who does not perform the service.
 */
export class WhatsappBookingToolHandler extends AiToolHandlerBase {

  private readonly appointments: AppointmentsService;
  private readonly availability: AvailabilityService;
  private readonly branches: BranchService;
  private readonly customers: CustomerService;
  private readonly dataSource: AiToolHandlerDeps['dataSource'];
  private readonly discovery: PublicDiscoveryService;
  private readonly sessions: ConversationSessionService;
  private readonly paymentLink: AiBookingPaymentLink;
  private readonly tenants: TenantService;

  constructor(
    deps: WhatsappBookingToolDeps,
    private readonly availabilityTool: AvailabilityToolHandler,
  ) {
    super(deps);
    this.appointments = deps.appointments;
    this.availability = deps.availability;
    this.branches = deps.branches;
    this.customers = deps.customers;
    this.dataSource = deps.dataSource;
    this.discovery = deps.discovery;
    this.sessions = deps.sessions;
    this.paymentLink = deps.paymentLink;
    this.tenants = deps.tenants;
  }

  /**
   * The WhatsApp booking tools this handler runs (see `AiToolRoute`). Each step
   * is session state; `booking_confirm` claims a real idempotency key.
   */
  routes(): AiToolRoutes {
    const step = (
      run: AiToolRoute['run'],
    ): AiToolRoute => ({ sessionState: true, run });
    const T = AI_WHATSAPP_BOOKING_TOOL;
    return {
      [T.GET_OPTIONS]: step((ctx, args) => this.getOptions(ctx, args)),
      [T.SET_LOCATION]: step((ctx, args) => this.setLocation(ctx, args)),
      [T.SELECT_BRANCH]: step((ctx, args) => this.selectBranch(ctx, args)),
      [T.SELECT_CATEGORY]: step((ctx, args) => this.selectCategory(ctx, args)),
      [T.SELECT_SERVICE]: step((ctx, args) => this.selectService(ctx, args)),
      [T.SELECT_DOCTOR]: step((ctx, args) => this.selectDoctor(ctx, args)),
      [T.SELECT_SLOT]: step((ctx, args) => this.selectSlot(ctx, args)),
      [T.SET_INSURANCE]: step((ctx, args) => this.setInsurance(ctx, args)),
      [T.REVIEW]: step((ctx) => this.review(ctx)),
      [T.START_OVER]: step((ctx) => this.startOver(ctx)),
      [T.CONFIRM]: { run: (ctx, args) => this.confirm(ctx, args) },
    };
  }

  // ───────────────────────────── Tools ───────────────────────────────────── //

  /** `booking_get_options` — the current step (or an earlier one) and its live options. */
  async getOptions(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const current = currentStep(loaded.draft, loaded.facts);

    let step = current;
    if (args.step !== undefined && args.step !== null && args.step !== '') {
      if (!isBookingStep(args.step)) {
        return {
          success: false,
          errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
          error: `step must be one of ${BOOKING_STEP_ORDER.join(', ')}.`,
        };
      }
      if (stepNumber(args.step) > stepNumber(current)) {
        return {
          success: false,
          errorCode: WHATSAPP_BOOKING_ERROR.STEP_OUT_OF_ORDER,
          error: `The booking is at step ${stepNumber(current)} (${current}); ${args.step} cannot be shown before it is done.`,
          guidance: 'Do not skip steps. Ask the patient for the current step.',
          current: await this.optionsFor(ctx, loaded, current, {}),
        };
      }
      step = args.step;
    }
    if (step === BOOKING_STEP.REVIEW) return this.reviewLoaded(ctx, loaded);
    return {
      ...(await this.optionsFor(ctx, loaded, step, args)),
      ...loaded.notes,
    };
  }

  /** `booking_set_location` — the patient's city, by id or from a shared pin. */
  async setLocation(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const outOfOrder = await this.outOfOrder(ctx, loaded, BOOKING_STEP.LOCATION);
    if (outOfOrder) return outOfOrder;

    if (!loaded.facts.locationRequired) {
      return {
        success: true,
        locationNeeded: false,
        note: 'All of this clinic\'s branches are in one city, so no location is needed.',
        next: await this.nextFor(ctx, loaded),
      };
    }

    const cities = this.cityOptions(loaded.branches);
    let cityId = this.uuid(args.cityId);
    if (!cityId) {
      const lat = typeof args.latitude === 'number' ? args.latitude : NaN;
      const lng = typeof args.longitude === 'number' ? args.longitude : NaN;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        cityId = nearestBranchCity(loaded.branches, lat, lng);
      }
    }
    const city = cityId ? cities.find((c) => c.id === cityId) : undefined;
    if (!city) {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
        error:
          'That is not one of the cities this clinic has branches in. Use a cityId from these options.',
        current: await this.optionsFor(ctx, loaded, BOOKING_STEP.LOCATION, {}),
      };
    }

    const patch: SessionPatch =
      loaded.draft.cityId === city.id
        ? {}
        : {
            ...selectionPatch(BOOKING_STEP.LOCATION, city.id),
            ...rememberService(loaded.draft),
          };
    // A city with exactly one branch has no branch choice to make.
    const inCity = loaded.branches.filter((b) => b.city_id === city.id);
    const noCity = loaded.branches.filter((b) => !b.city_id);
    if (
      !loaded.draft.branchId &&
      inCity.length === 1 &&
      noCity.length === 0
    ) {
      Object.assign(patch, { selectedBranchId: inCity[0].id });
    }
    return this.afterSelect(ctx, loaded, patch, { city: city.name });
  }

  /** `booking_select_branch` — one of THIS clinic's active branches. */
  async selectBranch(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const outOfOrder = await this.outOfOrder(ctx, loaded, BOOKING_STEP.BRANCH);
    if (outOfOrder) return outOfOrder;

    const branchId = this.uuid(args.branchId);
    // Tenant isolation: only this clinic's own active branches are candidates,
    // so another clinic's branch id is simply "not an option".
    const branch = branchId
      ? loaded.branches.find((b) => b.id === branchId)
      : undefined;
    if (!branch) {
      return this.invalidChoice(
        ctx,
        loaded,
        BOOKING_STEP.BRANCH,
        "That is not one of this clinic's branches. Other clinics cannot be booked on this number.",
      );
    }
    if (loaded.draft.branchId === branch.id) {
      return this.unchanged(ctx, loaded, { branch: branch.name });
    }
    const patch: SessionPatch = {
      ...selectionPatch(BOOKING_STEP.BRANCH, branch.id),
      ...rememberService(loaded.draft),
    };
    // Keep the city consistent with the branch actually chosen.
    if (branch.city_id && branch.city_id !== loaded.draft.cityId) {
      patch.selectedCityId = branch.city_id;
    }
    return this.afterSelect(ctx, loaded, patch, { branch: branch.name });
  }

  /** `booking_select_category` — a main category with something bookable at the branch. */
  async selectCategory(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const outOfOrder = await this.outOfOrder(ctx, loaded, BOOKING_STEP.CATEGORY);
    if (outOfOrder) return outOfOrder;

    const raw = this.str(args.categoryId)?.trim();
    const categoryId =
      raw === UNCATEGORIZED_CATEGORY_ID ? raw : this.uuid(raw);
    const catalog = await this.catalog(loaded);
    const category = categoryId
      ? categoriesOf(catalog).find((c) => c.id === categoryId)
      : undefined;
    if (!category) {
      return this.invalidChoice(
        ctx,
        loaded,
        BOOKING_STEP.CATEGORY,
        'That is not one of the categories bookable at this branch.',
      );
    }
    if (loaded.draft.categoryId === category.id) {
      return this.unchanged(ctx, loaded, { category: category.name });
    }
    return this.afterSelect(
      ctx,
      loaded,
      selectionPatch(BOOKING_STEP.CATEGORY, category.id),
      { category: category.name },
    );
  }

  /**
   * `booking_select_service` — a service bookable at the chosen branch, by id
   * (from the options) or by the name the patient used.
   *
   * Accepted whenever the patient says it, not only at its step: refusing a
   * service named before the branch or category was chosen is what made the
   * assistant ask for it again later. Before a branch it is remembered; after
   * one it is recorded and its category comes with it. An id from outside the
   * chosen category is still refused — ids come from the options, so that one
   * is the model's mistake, while a name is the patient's own choice.
   */
  async selectService(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const serviceId = this.uuid(args.serviceId);
    const serviceName = this.str(args.serviceName)?.trim();
    const { categoryId } = loaded.draft;
    if (!loaded.draft.branchId) {
      return this.serviceBeforeBranch(ctx, loaded, serviceId, serviceName);
    }

    const catalog = await this.catalog(loaded);
    let service: CatalogRow | undefined;
    if (serviceId) {
      service = (categoryId ? servicesIn(catalog, categoryId) : catalog).find(
        (s) => s.id === serviceId,
      );
    } else if (serviceName) {
      const hits = matchServicesByName(serviceName, catalog);
      const inCategory = servicesIn(hits, categoryId);
      const matches = inCategory.length === 1 ? inCategory : hits;
      if (matches.length !== 1) {
        return this.serviceNameUnclear(ctx, loaded, matches, catalog);
      }
      service = matches[0];
    }
    if (!service) {
      return this.invalidChoice(
        ctx,
        loaded,
        BOOKING_STEP.SERVICE,
        'That service is not offered in the chosen category at this branch.',
      );
    }
    if (loaded.draft.serviceId === service.id) {
      return this.unchanged(ctx, loaded, { service: service.name });
    }
    return this.afterSelect(
      ctx,
      loaded,
      {
        ...selectionPatch(BOOKING_STEP.SERVICE, service.id),
        selectedCategoryId: categoryIdOf(service),
        wantedServiceId: SESSION_UNSET,
      },
      { service: service.name },
    );
  }

  /** No branch yet: keep the service the patient named and go on with the current step. */
  private async serviceBeforeBranch(
    ctx: ToolContext,
    loaded: Loaded,
    serviceId: string | undefined,
    serviceName: string | undefined,
  ): Promise<ToolResult> {
    const services = await this.discovery.listTenantServices(loaded.tenantId);
    const matches = serviceId
      ? services.filter((s) => s.id === serviceId)
      : matchServicesByName(serviceName, services);
    if (matches.length !== 1) {
      return this.serviceNameUnclear(ctx, loaded, matches, services);
    }
    const [service] = matches;
    await this.sessions.patch(ctx.tenantId, ctx.aiConversationId, {
      wantedServiceId: service.id,
    });
    return {
      success: true,
      remembered: {
        service: service.name,
        ...(service.onlyAtBranches
          ? { offeredOnlyAtBranches: service.onlyAtBranches }
          : {}),
      },
      guidance:
        'The service is recorded and is applied as soon as a branch that offers it is chosen. Do NOT ask for the service or its category again; ask only the question in `next`.',
      next: await this.nextFor(ctx, loaded),
    };
  }

  /** The patient's words fit several services, or none: let them (or the model) pick by name. */
  private async serviceNameUnclear(
    ctx: ToolContext,
    loaded: Loaded,
    matches: { id: string; name: string }[],
    all: { name: string }[],
  ): Promise<ToolResult> {
    if (matches.length > 1) {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.SEVERAL_SERVICES_MATCH,
        error: 'More than one service fits what the patient asked for.',
        guidance:
          'Ask which of these they mean, by name, then call booking_select_service with that exact serviceName.',
        current: {
          step: BOOKING_STEP.SERVICE,
          options: matches.map((s) => ({ id: s.id, name: s.name })),
        },
      };
    }
    return {
      success: false,
      errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
      error: 'No service has that name.',
      serviceNames: all.slice(0, MAX_SERVICE_NAMES).map((s) => s.name),
      guidance:
        'If one of serviceNames is what the patient asked for in another language or wording, call booking_select_service again with that exact serviceName, without asking them. Otherwise say it is not offered and continue with `current`.',
      current: await this.nextFor(ctx, loaded),
    };
  }

  /** `booking_select_doctor` — a doctor at the branch configured for the chosen service. */
  async selectDoctor(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const outOfOrder = await this.outOfOrder(ctx, loaded, BOOKING_STEP.DOCTOR);
    if (outOfOrder) return outOfOrder;

    const staffId = this.uuid(args.staffId);
    const doctor = staffId
      ? (await this.doctors(loaded)).find((d) => d.id === staffId)
      : undefined;
    if (!doctor) {
      return this.invalidChoice(
        ctx,
        loaded,
        BOOKING_STEP.DOCTOR,
        'That doctor does not provide the chosen service at this branch.',
      );
    }
    if (loaded.draft.staffId === doctor.id) {
      return this.unchanged(ctx, loaded, { doctor: doctor.name });
    }
    return this.afterSelect(
      ctx,
      loaded,
      selectionPatch(BOOKING_STEP.DOCTOR, doctor.id),
      { doctor: doctor.name },
    );
  }

  /** `booking_select_slot` — a time the availability engine confirms is still free. */
  async selectSlot(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const outOfOrder = await this.outOfOrder(ctx, loaded, BOOKING_STEP.SLOT);
    if (outOfOrder) return outOfOrder;

    // Strict shape, not `new Date()`, which accepts free text ("at 5").
    const startAt = this.str(args.startAt)?.trim();
    if (!isIsoInstant(startAt)) {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
        error:
          'startAt must be a slot startAt exactly as booking_get_options returned it.',
        current: await this.optionsFor(ctx, loaded, BOOKING_STEP.SLOT, {}),
      };
    }
    const iso = new Date(startAt).toISOString();
    const check = await this.slotCheck(loaded, iso);
    if (!check.bookable) {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.SLOT_NOT_AVAILABLE,
        error: `That time cannot be booked (${check.reasons.join('; ')}).`,
        guidance:
          'Do not record or confirm this time. Offer only the times listed in `current`.',
        current: await this.optionsFor(ctx, loaded, BOOKING_STEP.SLOT, {}),
      };
    }
    if (loaded.draft.startAt && sameInstant(loaded.draft.startAt, iso)) {
      return this.unchanged(ctx, loaded, this.localTime(loaded, iso));
    }
    return this.afterSelect(
      ctx,
      loaded,
      selectionPatch(BOOKING_STEP.SLOT, iso),
      this.localTime(loaded, iso),
    );
  }

  /**
   * `booking_set_insurance` — the patient's yes/no for this visit. A fact about
   * the patient, so it is accepted whenever they mention it and not asked later.
   */
  async setInsurance(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    if (typeof args.hasInsurance !== 'boolean') {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
        error: 'hasInsurance must be true or false — the patient\'s own answer.',
      };
    }
    const loaded = await this.loadFor(ctx);
    const patch: SessionPatch =
      loaded.draft.hasInsurance === args.hasInsurance
        ? {}
        : { bookingHasInsurance: args.hasInsurance };
    return this.afterSelect(ctx, loaded, patch, {
      insurance: args.hasInsurance ? 'yes' : 'no',
    });
  }

  /** `booking_review` — re-validate everything, then issue the confirmation. */
  async review(ctx: ToolContext): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    return this.reviewLoaded(ctx, loaded);
  }

  /** `booking_confirm` — book exactly what was reviewed, after a later "yes". */
  async confirm(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return this.refusedConfirm(ctx, args, refused);
    // One patient per WhatsApp conversation: the one the bridge bound. Never
    // a model-supplied id (this tool takes none anyway).
    if (!ctx.customerId) {
      const reason = 'No patient is identified for this conversation.';
      await this.recordAttempt(
        ctx,
        AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
        args,
        'DENIED',
        reason,
      );
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.PATIENT_NOT_IDENTIFIED,
        error: `${reason} Offer to connect the person with the clinic team (request_human_handover).`,
      };
    }
    if (!(ctx.permissions ?? []).includes(PERMISSION.APPOINTMENTS_CREATE)) {
      const reason = `Forbidden: booking requires the "${PERMISSION.APPOINTMENTS_CREATE}" permission.`;
      await this.recordAttempt(
        ctx,
        AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
        args,
        'DENIED',
        reason,
      );
      return { success: false, error: reason };
    }

    const loaded = await this.loadFor(ctx);
    const { draft, session } = loaded;

    // A repeated "yes" after the booking went through: the selection was
    // cleared on success, so there is nothing to book — say what WAS booked.
    const last = session.lastBooking;
    if (
      !draft.startAt &&
      last &&
      Date.now() - new Date(last.at).getTime() < WHATSAPP_LAST_BOOKING_WINDOW_MS
    ) {
      await this.recordAttempt(
        ctx,
        AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
        args,
        'REFUSED',
        'already booked',
      );
      return {
        success: true,
        alreadyBooked: true,
        appointmentId: last.appointmentId,
        ...toolLocalAppointmentTimes(last.startAt, null, this.zone(loaded)),
        guidance:
          'This booking was ALREADY created a moment ago; nothing new was booked. Tell the patient it is confirmed — do not book it again.',
      };
    }

    const missing = missingPrerequisite(
      BOOKING_STEP.CONFIRM,
      draft,
      loaded.facts,
    );
    if (missing && missing !== BOOKING_STEP.REVIEW) {
      return this.refusedConfirm(
        ctx,
        args,
        await this.stepOutOfOrder(ctx, loaded, BOOKING_STEP.CONFIRM, missing),
      );
    }
    const key = reviewKey(draft);
    const token = session.pendingConfirmations?.[key]?.token;
    const verdict = await this.verifyConfirmation(ctx, key);
    if (verdict === 'none') {
      return this.refusedConfirm(ctx, args, {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.REVIEW_REQUIRED,
        error:
          'Nothing has been reviewed for this exact booking (or the review expired, or a choice changed since).',
        guidance:
          'Call booking_review, show the summary, and wait for the patient to confirm in their next message.',
      });
    }
    if (verdict === 'same_turn') {
      return this.refusedConfirm(ctx, args, {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.AWAITING_PATIENT_CONFIRMATION,
        error: 'The patient has not answered the review yet.',
        guidance:
          'Show the summary and ask the patient to confirm. Call booking_confirm only after they reply yes in a NEW message.',
      });
    }

    const branchId = draft.branchId!;
    const staffId = draft.staffId!;
    const serviceId = draft.serviceId!;
    const startAt = draft.startAt!;
    const hasInsurance = draft.hasInsurance === true;
    const boundCustomerId = ctx.customerId;
    const mainCategoryId =
      draft.categoryId && draft.categoryId !== UNCATEGORIZED_CATEGORY_ID
        ? draft.categoryId
        : undefined;

    // One review → one booking: the review token is part of the key, so a
    // retried or doubled call replays instead of booking twice, while a NEW
    // review (after a failure) is free to try again.
    const result = await this.run(
      ctx,
      AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
      `wa_book:${ctx.aiConversationId}:${token ?? `${staffId}:${startAt}`}`,
      args,
      async () => {
        const patient = await this.bookingPatient(
          ctx,
          boundCustomerId,
          session,
        );
        const customerId = patient.customerId;
        if (patient.trusted) {
          await this.persistInsurance(ctx.tenantId, customerId, hasInsurance);
        }
        const notes = [
          patient.identityOnRecord ? undefined : IDENTITY_NOT_SAVED_NOTE,
          patient.phoneOnRecord || !patient.phone
            ? undefined
            : otherPhoneNote(patient.phone),
        ]
          .filter(Boolean)
          .join('\n');
        // The ONE booking path every channel uses: tenant, branch ⊂ clinic,
        // service at branch and in the main category, doctor at branch and
        // configured for the service, slot free (transactional) — all
        // re-checked here, whatever this class checked before.
        const appt = await this.appointments.create(
          ctx.tenantId,
          ctx.actorUserId!,
          {
            branchId,
            customerId,
            staffId,
            startAt,
            serviceIds: [serviceId],
            ...(mainCategoryId ? { mainCategoryId } : {}),
            source: AppointmentSource.WHATSAPP_BOT,
            hasInsurance,
            ...(notes ? { notes } : {}),
          },
        );
        if (patient.rebind) {
          await moveWhatsappChat(
            this.dataSource,
            ctx.tenantId,
            ctx.aiConversationId,
            boundCustomerId,
            customerId,
          ).catch((err) =>
            this.logger.warn(
              `booked, but the WhatsApp chat was not moved to the patient's record: ${this.msg(err)}`,
            ),
          );
        }
        const paymentLink = hasInsurance
          ? undefined
          : await this.paymentLink.maybeCreate(ctx.tenantId, appt);
        const outcome = {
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
          hasInsurance,
          ...(paymentLink ? { paymentLink } : {}),
        };
        // `run()` replays resultJson on a repeated call, so it carries the
        // same success flag and times as the first answer.
        return {
          appointmentId: appt.id,
          resultJson: outcome,
          toolResult: outcome,
        };
      },
    );

    if (result.success === true) {
      await this.sessions.patch(ctx.tenantId, ctx.aiConversationId, {
        ...startOverPatch(
          ctx.tenantId,
          loaded.branches.length === 1 ? loaded.branches[0].id : undefined,
        ),
        patientIdentity: SESSION_UNSET,
        lastBooking: {
          appointmentId: String(result.appointmentId ?? ''),
          startAt: new Date(String(result.startAt ?? startAt)).toISOString(),
          at: new Date().toISOString(),
        },
      });
      return {
        ...result,
        guidance:
          'The appointment is booked. Confirm it to the patient in one or two short lines (date, time, doctor, branch). If there is a paymentLink, share its payUrl.',
      };
    }

    // The ledger could not tell whether the write happened (not a refusal the
    // application recorded): neither "booked" nor "not booked" is true, so no
    // new time is offered and nothing is cleared.
    if (
      typeof result.error === 'string' &&
      result.error.includes('manual verification')
    ) {
      return {
        ...result,
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.BOOKING_FAILED,
        guidance:
          'The outcome is not known. Do not say it is booked and do not say it failed; tell the patient the clinic team will confirm, and call request_human_handover.',
      };
    }

    // Refused at commit (most often: the time was taken meanwhile). The time
    // is cleared and fresh times are offered; every earlier choice stays.
    const cleared = applySessionPatch(session, clearFromPatch(BOOKING_STEP.SLOT));
    await this.sessions.patch(
      ctx.tenantId,
      ctx.aiConversationId,
      clearFromPatch(BOOKING_STEP.SLOT),
    );
    const view = this.view(loaded, cleared);
    return {
      ...result,
      success: false,
      errorCode: WHATSAPP_BOOKING_ERROR.BOOKING_FAILED,
      guidance:
        'Nothing was booked. Tell the patient briefly and offer the times in `next`. Never say it is booked.',
      next: await this.optionsFor(ctx, view, BOOKING_STEP.SLOT, {}),
    };
  }

  /**
   * A confirm that never reached the booking still leaves one audit row
   * (AI-008): refusals here are not claims, so they use the attempt namespace.
   */
  private async refusedConfirm(
    ctx: ToolContext,
    args: Record<string, unknown>,
    result: ToolResult,
  ): Promise<ToolResult> {
    await this.recordAttempt(
      ctx,
      AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
      args,
      'REFUSED',
      typeof result.error === 'string' ? result.error : 'refused',
    ).catch(() => undefined);
    return result;
  }

  /** `booking_start_over` — clear the booking being assembled. */
  async startOver(ctx: ToolContext): Promise<ToolResult> {
    const refused = this.refuseGuest(ctx);
    if (refused) return refused;
    const loaded = await this.loadFor(ctx);
    const patch = startOverPatch(
      ctx.tenantId,
      loaded.branches.length === 1 ? loaded.branches[0].id : undefined,
    );
    const session = await this.sessions.patch(
      ctx.tenantId,
      ctx.aiConversationId,
      patch,
    );
    const view = this.view(loaded, session);
    return {
      success: true,
      cleared: true,
      next: await this.optionsFor(
        ctx,
        view,
        currentStep(view.draft, view.facts),
        {},
      ),
    };
  }

  // ───────────────────────── Pinned context block ───────────────────────── //

  /**
   * The booking state for the WhatsApp system prompt: the step, what has been
   * chosen (re-read from the database), and the current step's options WITH
   * ids — a tapped WhatsApp list row reaches the next turn as its title only,
   * and this is where the model maps that title back to the id it must pass.
   *
   * Read-only: a stale selection is shown as it will be once reconciled, but
   * nothing is written while building a prompt. Most important lines first:
   * the block is truncated from the END.
   */
  async describeState(tenantId: string, aiConversationId: string): Promise<string> {
    const loaded = await this.load(tenantId, aiConversationId, undefined, false);
    const { draft, facts, branches, session } = loaded;
    const zone = this.zone(loaded);
    const step = currentStep(draft, facts);

    const lines: string[] = [
      'WHATSAPP BOOKING STATE (server-enforced; re-read from the database this turn). Use it only when the patient wants to book.',
      `- ${describeToday(zone)}`,
      ...(await this.describeClinicName(tenantId)),
      `- Step ${stepNumber(step)}/${BOOKING_STEP_COUNT} ${step}: ${NEXT_ACTION[step]}`,
    ];

    const chosen: string[] = [];
    const branch = branches.find((b) => b.id === draft.branchId);
    if (facts.locationRequired && draft.cityId) {
      const city = this.cityOptions(branches).find((c) => c.id === draft.cityId);
      if (city) chosen.push(`city ${this.oneLine(city.name)}`);
    }
    if (branch) chosen.push(`branch ${this.oneLine(branch.name)}`);
    const catalog = branch ? await this.catalog(loaded) : [];
    if (draft.categoryId) {
      const category = categoriesOf(catalog).find((c) => c.id === draft.categoryId);
      if (category) chosen.push(`category ${this.oneLine(category.name)}`);
    }
    if (draft.serviceId) {
      const service = catalog.find((s) => s.id === draft.serviceId);
      if (service) {
        chosen.push(
          `service ${this.oneLine(service.name)} (${service.durationMinutes} min, ${priceText(service.price)})`,
        );
      }
    }
    if (draft.staffId && draft.serviceId) {
      const doctor = (await this.doctors(loaded)).find((d) => d.id === draft.staffId);
      if (doctor) chosen.push(`doctor ${this.oneLine(doctor.name)}`);
    }
    if (draft.startAt) {
      const local = describeInstant(draft.startAt, zone);
      if (local) chosen.push(`time ${local.date} ${local.time12}`);
    }
    if (typeof draft.hasInsurance === 'boolean') {
      chosen.push(`insurance ${draft.hasInsurance ? 'yes' : 'no'}`);
    }
    const identity = readPatientIdentity(session);
    if (identity) chosen.push(`${describePatientIdentity(identity)} received`);
    lines.push(`- chosen: ${chosen.length ? chosen.join(' | ') : 'nothing yet'}`);

    if (session.wantedServiceId && !draft.serviceId) {
      const wanted = (await this.discovery.listTenantServices(tenantId)).find(
        (s) => s.id === session.wantedServiceId,
      );
      if (wanted) {
        lines.push(
          branch
            ? `- the patient asked for "${this.oneLine(wanted.name)}", which this branch does not offer: say so, offer another branch or service.`
            : `- already asked for: service "${this.oneLine(wanted.name)}" — applied with the branch; never ask for the service again.`,
        );
      }
    }

    const last = session.lastBooking;
    if (
      last &&
      Date.now() - new Date(last.at).getTime() < WHATSAPP_LAST_BOOKING_WINDOW_MS
    ) {
      const local = describeInstant(last.startAt, zone);
      lines.push(
        `- just booked in this chat: ${local ? `${local.date} ${local.time12}` : last.startAt} — already confirmed; never book it again.`,
      );
    }

    lines.push(
      '- Follow the steps in order. Pass only ids listed here or returned by booking tools; never show an id to the patient.',
    );

    const options = await this.listOptions(loaded, step);
    if (options) {
      const shown = options.slice(0, CONTEXT_MAX_OPTIONS);
      lines.push(
        `- ${step} options (id = name): ${
          shown.length
            ? shown.map((o) => `${o.id} = ${this.oneLine(o.name)}`).join('; ')
            : 'none'
        }${options.length > shown.length ? ` (+${options.length - shown.length} more: booking_get_options)` : ''}`,
      );
    }
    // Last on purpose: the lowest-priority line is the one a truncated block
    // loses. Omitted at an unfiltered BRANCH step, whose options line already
    // lists every branch with its id.
    if (!(step === BOOKING_STEP.BRANCH && !facts.locationRequired)) {
      lines.push(this.describeBranchRoster(loaded));
    }
    return lines.join('\n');
  }

  /**
   * WHO this WhatsApp number is: the clinic (tenant) by its own name, and the
   * branches that clinic has — stated APART, so the model never has to guess
   * the clinic's name from a branch name.
   *
   * Root cause this closes (2026-12-17): nothing on this channel ever told the
   * model the clinic's name. The system prompt says "THIS IS ONE CLINIC" without
   * naming it, and the only proper name this block carried was the BRANCH — for
   * a one-branch clinic it is chosen automatically, so "chosen: branch X" was
   * the one name in sight and the assistant introduced the clinic as "X".
   *
   * Single source of truth: the clinic's name is `tenants.name` (the same column
   * `branchInfo().clinic.name` and the booking review read), via
   * `TenantService.findById`; the branches are the SAME active list `load()`
   * reads for the booking steps, so the two can never disagree. Both are scoped
   * to `tenantId` — the conversation's tenant, fixed by the number the patient
   * wrote to — so another clinic's name or branches can never appear here.
   * Clinic-owned text is collapsed to one short line (prompt-injection guard).
   *
   * A failed name lookup degrades to no name line rather than to no block.
   * The roster is `describeBranchRoster`, appended LAST by `describeState`.
   */
  private async describeClinicName(tenantId: string): Promise<string[]> {
    let name = '';
    try {
      name = this.oneLine((await this.tenants.findById(tenantId)).name);
    } catch (err) {
      this.logger.warn(
        `clinic name unavailable for the WhatsApp state block (tenant=${tenantId}): ${this.msg(err)}`,
      );
    }
    return name
      ? [
          `- clinic: "${name}" (this number's only clinic; call it by this name, never by a branch name; no other clinic is served here)`,
        ]
      : [];
  }

  /**
   * The clinic's active branches (see `describeClinicName`) — branches OF the
   * clinic, by NAME only: an id costs ~12 budget tokens, and the ids are where
   * the steps need them (the BRANCH options / `booking_get_options`). The city
   * is added only when the branches span several cities.
   */
  private describeBranchRoster(loaded: Loaded): string {
    const { branches, facts } = loaded;
    const shown = branches.slice(0, CONTEXT_MAX_BRANCHES);
    const list = shown.length
      ? shown
          .map((b) => {
            const city = facts.locationRequired
              ? b.city?.name_en || b.city?.name_ar
              : undefined;
            return `${this.oneLine(b.name)}${city ? ` (${this.oneLine(city)})` : ''}`;
          })
          .join('; ')
      : 'none';
    const more =
      branches.length > shown.length ? ` (+${branches.length - shown.length} more)` : '';
    return `- this clinic's ${branches.length} branch(es), not separate clinics: ${list}${more}`;
  }

  // ────────────────────────────── State ──────────────────────────────────── //

  /**
   * The session, reconciled with what is true now:
   *  - the clinic is THIS number's clinic — a session naming another clinic (or
   *    none) starts over, so nothing from another clinic's context survives;
   *  - a branch that is no longer active is dropped with everything after it;
   *  - a clinic with one active branch has that branch chosen;
   *  - a step with one possible answer is filled in ({@link settle}).
   * `persist` writes the reconciliation; the prompt builder reads without it.
   */
  private async load(
    tenantId: string,
    aiConversationId: string,
    boundCustomerId: string | undefined,
    persist: boolean,
  ): Promise<Loaded> {
    const raw = await this.sessions.get(tenantId, aiConversationId);
    const branches = (await this.branches.findAll(tenantId)).filter(
      (b) => b.is_active,
    );
    const reconciled = reconcilePatch(tenantId, raw, branches);
    const base = {
      tenantId,
      branches,
      identityOnFile: await this.identityOnFile(tenantId, raw, boundCustomerId),
    };
    const settled = await this.settle(
      this.view(base, applySessionPatch(raw, reconciled)),
    );
    const patch = { ...reconciled, ...settled.patch };
    let session = raw;
    if (Object.keys(patch).length > 0) {
      session = persist
        ? await this.sessions.patch(tenantId, aiConversationId, patch)
        : applySessionPatch(raw, patch);
    }
    return this.view(base, session, settled.notes);
  }

  private loadFor(ctx: ToolContext): Promise<Loaded> {
    return this.load(ctx.tenantId, ctx.aiConversationId, ctx.customerId, true);
  }

  /** `session` seen against the facts `base` already read. */
  private view(
    base: Pick<Loaded, 'tenantId' | 'branches'> &
      ({ identityOnFile: boolean } | Pick<Loaded, 'facts'>),
    session: AiSession,
    notes: SettleNotes = {},
  ): Loaded {
    const draft = draftFromSession(session);
    const { tenantId, branches } = base;
    return {
      tenantId,
      session,
      draft,
      branches,
      notes,
      facts: {
        locationRequired: distinctCityIds(branches).length > 1,
        identityOnFile:
          'facts' in base ? base.facts.identityOnFile : base.identityOnFile,
        reviewed: hasLiveReview(session, draft),
      },
    };
  }

  /**
   * Fills in everything the patient does not have to be asked, after a change or
   * on a fresh read:
   *  - the service they named earlier (or had before moving branch), with its
   *    category, when the chosen branch offers it;
   *  - the doctor and time they had (`earlier`), when both are still valid —
   *    the rule both assistants share (`keepValidChoices`);
   *  - a category or doctor that is the only one there is.
   * Everything stays changeable, and the review shows all of it before booking.
   */
  private async settle(
    view: Loaded,
    earlier: Pick<BookingDraft, 'staffId' | 'startAt'> = {},
  ): Promise<{ patch: SessionPatch; notes: SettleNotes }> {
    const { draft, session, tenantId } = view;
    const patch: SessionPatch = {};
    const notes: SettleNotes = {};
    const { branchId } = draft;
    if (!branchId) return { patch, notes };

    let { categoryId, serviceId } = draft;
    const kept: string[] = [];
    const auto: Record<string, string> = {};
    if (!serviceId && (!categoryId || session.wantedServiceId)) {
      const catalog = await this.catalog(view);
      const wanted = session.wantedServiceId
        ? catalog.find((s) => s.id === session.wantedServiceId)
        : undefined;
      if (wanted && (!categoryId || categoryId === categoryIdOf(wanted))) {
        categoryId = categoryIdOf(wanted);
        serviceId = wanted.id;
        Object.assign(patch, {
          selectedCategoryId: categoryId,
          selectedServiceIds: [serviceId],
          wantedServiceId: SESSION_UNSET,
        });
        kept.push(`service ${wanted.name}`);
      } else if (wanted) {
        // They went on to choose another category: that is the newer answer.
        patch.wantedServiceId = SESSION_UNSET;
      } else if (session.wantedServiceId) {
        notes.serviceNotOfferedHere = true;
      }
      const categories = categoriesOf(catalog);
      if (!categoryId && categories.length === 1) {
        categoryId = categories[0].id;
        patch.selectedCategoryId = categoryId;
        auto.category = categories[0].name;
      }
    }

    if (serviceId) {
      let staffId = draft.staffId;
      const candidate = staffId ?? earlier.staffId;
      if (candidate && !draft.startAt && (!staffId || earlier.startAt)) {
        const still = await keepValidChoices(
          { discovery: this.discovery, availability: this.availability },
          tenantId,
          branchId,
          {
            serviceIds: [serviceId],
            staffId: candidate,
            startAt: earlier.startAt,
          },
        );
        if (!staffId && still.staffId) {
          staffId = still.staffId;
          patch.selectedDoctorId = staffId;
          kept.push('doctor');
        }
        if (still.startAt) {
          patch.selectedStartAt = still.startAt;
          kept.push('time');
        }
      }
      if (!staffId) {
        const doctors = await this.doctors({
          ...view,
          draft: { ...draft, serviceId },
        });
        if (doctors.length === 1) {
          patch.selectedDoctorId = doctors[0].id;
          auto.doctor = doctors[0].name;
        }
      }
    }
    if (kept.length) notes.kept = kept;
    if (Object.keys(auto).length) notes.autoSelected = auto;
    return { patch, notes };
  }

  /**
   * Does the patient bound to this conversation already have an ID document on
   * their record? Not looked up when they gave one in this chat. Unreadable
   * means "no": they are asked, and the booking write still never overwrites.
   */
  private async identityOnFile(
    tenantId: string,
    session: AiSession,
    boundCustomerId: string | undefined,
  ): Promise<boolean> {
    const bound = boundCustomerId ?? session.context?.customerId;
    if (typeof bound !== 'string' || !bound) return false;
    if (readPatientIdentity(session)) return false;
    try {
      return !!(await this.customers.findOneOrThrow(tenantId, bound))
        ?.national_id;
    } catch {
      return false;
    }
  }

  /** Writes the patch, then answers with the next step (running the review when it is next). */
  private async afterSelect(
    ctx: ToolContext,
    loaded: Loaded,
    patch: SessionPatch,
    recorded: Record<string, unknown>,
  ): Promise<ToolResult> {
    const settled = await this.settle(
      this.view(loaded, applySessionPatch(loaded.session, patch)),
      loaded.draft,
    );
    const full = { ...patch, ...settled.patch };
    const session =
      Object.keys(full).length > 0
        ? await this.sessions.patch(ctx.tenantId, ctx.aiConversationId, full)
        : loaded.session;
    const view = this.view(loaded, session);
    return {
      success: true,
      recorded,
      ...settled.notes,
      next: await this.nextFor(ctx, view),
    };
  }

  /** The same choice again: nothing changes, nothing later is cleared. */
  private async unchanged(
    ctx: ToolContext,
    loaded: Loaded,
    recorded: Record<string, unknown>,
  ): Promise<ToolResult> {
    return {
      success: true,
      unchanged: true,
      recorded,
      next: await this.nextFor(ctx, loaded),
    };
  }

  private async nextFor(ctx: ToolContext, loaded: Loaded): Promise<ToolResult> {
    const step = currentStep(loaded.draft, loaded.facts);
    return step === BOOKING_STEP.REVIEW
      ? this.reviewLoaded(ctx, loaded)
      : this.optionsFor(ctx, loaded, step, {});
  }

  private async outOfOrder(
    ctx: ToolContext,
    loaded: Loaded,
    step: BookingStep,
  ): Promise<ToolResult | null> {
    const missing = missingPrerequisite(step, loaded.draft, loaded.facts);
    return missing ? this.stepOutOfOrder(ctx, loaded, step, missing) : null;
  }

  private async stepOutOfOrder(
    ctx: ToolContext,
    loaded: Loaded,
    step: BookingStep,
    missing: BookingStep,
  ): Promise<ToolResult> {
    return {
      success: false,
      errorCode: WHATSAPP_BOOKING_ERROR.STEP_OUT_OF_ORDER,
      error: `${step} cannot be done yet: step ${stepNumber(missing)} (${missing}) comes first.`,
      guidance:
        'Do not skip steps. Ask the patient for this step, offering only these options.',
      current: await this.optionsFor(ctx, loaded, missing, {}),
    };
  }

  private async invalidChoice(
    ctx: ToolContext,
    loaded: Loaded,
    step: BookingStep,
    error: string,
  ): Promise<ToolResult> {
    return {
      success: false,
      errorCode: WHATSAPP_BOOKING_ERROR.INVALID_CHOICE,
      error,
      guidance: 'Offer only these options, by name.',
      current: await this.optionsFor(ctx, loaded, step, {}),
    };
  }

  private refuseGuest(ctx: ToolContext): ToolResult | null {
    return this.isGuest(ctx)
      ? {
          success: false,
          error: 'This tool is not available in this context (no acting user).',
        }
      : null;
  }

  // ───────────────────────────── Options ─────────────────────────────────── //

  /** A step's answer for the model: what to ask, and the only valid choices. */
  private async optionsFor(
    ctx: ToolContext,
    loaded: Loaded,
    step: BookingStep,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const head = {
      success: true,
      step,
      stepNumber: stepNumber(step),
      totalSteps: BOOKING_STEP_COUNT,
      question: QUESTION[step],
    };

    switch (step) {
      case BOOKING_STEP.CLINIC:
      case BOOKING_STEP.LOCATION:
      case BOOKING_STEP.BRANCH:
      case BOOKING_STEP.CATEGORY:
      case BOOKING_STEP.SERVICE:
      case BOOKING_STEP.DOCTOR: {
        const options = (await this.listOptions(loaded, step)) ?? [];
        return {
          ...head,
          options,
          guidance: options.length
            ? 'Offer exactly these options by name (never ids), in one short question. Nothing else exists.'
            : EMPTY_GUIDANCE[step],
          ...(step === BOOKING_STEP.SERVICE
            ? { priceNote: 'A price marked "not published" has no listed price: never call it free, never state a number.' }
            : {}),
        };
      }
      case BOOKING_STEP.SLOT:
        return { ...head, ...(await this.slotOptions(loaded, args)) };
      case BOOKING_STEP.INSURANCE:
        return { ...head, ...(await this.insuranceOptions(ctx, loaded)) };
      case BOOKING_STEP.IDENTITY:
        return { ...head, guidance: ASK_FOR_IDENTITY };
      case BOOKING_STEP.REVIEW:
        return this.reviewLoaded(ctx, loaded);
      case BOOKING_STEP.CONFIRM:
        return {
          ...head,
          guidance:
            'The booking summary was shown and is waiting for the patient. If they reply yes, call booking_confirm; to change something, call the matching booking_select_* tool.',
        };
    }
  }

  /** The choices at a list step, or `undefined` for a step that is not a list. */
  private async listOptions(
    loaded: Loaded,
    step: BookingStep,
  ): Promise<BookingOption[] | undefined> {
    const { draft, branches } = loaded;
    switch (step) {
      case BOOKING_STEP.CLINIC:
        return [];
      case BOOKING_STEP.LOCATION:
        return this.cityOptions(branches);
      case BOOKING_STEP.BRANCH: {
        const inCity =
          loaded.facts.locationRequired && draft.cityId
            ? [
                ...branches.filter((b) => b.city_id === draft.cityId),
                ...branches.filter((b) => !b.city_id),
              ]
            : branches;
        return inCity.map((b) => ({
          id: b.id,
          name: b.name,
          ...(b.address ? { detail: b.address } : {}),
        }));
      }
      case BOOKING_STEP.CATEGORY:
        return categoriesOf(await this.catalog(loaded)).map((c) => ({
          id: c.id,
          name: c.name,
          detail: `${c.serviceCount} service${c.serviceCount === 1 ? '' : 's'}`,
        }));
      case BOOKING_STEP.SERVICE:
        return servicesIn(await this.catalog(loaded), draft.categoryId).map(
          (s) => ({
            id: s.id,
            name: s.name,
            detail: `${s.durationMinutes} min · ${priceText(s.price)}`,
          }),
        );
      case BOOKING_STEP.DOCTOR:
        return (await this.doctors(loaded)).map((d) => {
          const identity = [d.title, d.classifications?.[0]?.name]
            .filter((x): x is string => !!x)
            .join(' · ');
          return { id: d.id, name: d.name, ...(identity ? { detail: identity } : {}) };
        });
      default:
        return undefined;
    }
  }

  /** Real free times for the chosen doctor, sized by the chosen service — the shared engine. */
  private async slotOptions(
    loaded: Loaded,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { draft } = loaded;
    const date = this.str(args.date);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return {
        success: false,
        error: 'date must be YYYY-MM-DD, resolved from the date in the context block.',
      };
    }
    const selection = await this.discovery.serviceSelection(
      loaded.tenantId,
      draft.branchId!,
      [draft.serviceId!],
      { staffId: draft.staffId },
    );
    if (!(selection.minutes > 0)) {
      return {
        success: false,
        error: 'Bookable times cannot be calculated for this service.',
        guidance: 'Offer another service or connect the patient with the clinic team.',
      };
    }
    try {
      const answer = await this.availabilityTool.search(
        {
          tenantId: loaded.tenantId,
          branchId: draft.branchId!,
          staffId: draft.staffId!,
          serviceMinutes: selection.minutes,
        },
        date,
        args.daysAhead,
      );
      return {
        ...answer,
        guidance:
          answer.slotCount > 0
            ? `${answer.guidance} Pass the chosen slot's startAt to booking_select_slot.`
            : `${answer.guidance} You may also offer another doctor (booking_get_options step DOCTOR).`,
      };
    } catch (err) {
      this.logger.warn(
        `whatsapp booking: availability lookup failed: ${this.msg(err)}`,
      );
      return {
        success: false,
        error: 'Availability could not be checked right now because of a system problem.',
        guidance:
          'This says nothing about whether the doctor is free. Apologise, try once more, or offer the clinic team.',
      };
    }
  }

  private async insuranceOptions(
    ctx: ToolContext,
    loaded: Loaded,
  ): Promise<Record<string, unknown>> {
    const [customer, info] = await Promise.all([
      ctx.customerId
        ? this.customers
            .findOneOrThrow(ctx.tenantId, ctx.customerId)
            .catch(() => null)
        : Promise.resolve(null),
      loaded.draft.branchId
        ? this.discovery
            .branchInfo(loaded.draft.branchId, { tenantId: loaded.tenantId })
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const onFile = customer?.has_health_insurance ?? null;
    return {
      options: [
        { id: 'yes', name: 'Yes' },
        { id: 'no', name: 'No' },
      ],
      onFile,
      acceptedInsurance: info?.acceptedInsurance ?? [],
      insuranceListConfigured: info?.insuranceListConfigured ?? false,
      guidance:
        (onFile === null
          ? 'Ask yes or no.'
          : `The patient answered ${onFile ? 'YES' : 'NO'} last time: ask them to confirm it for this visit.`) +
        ' If they ask which insurers are accepted, name only acceptedInsurance; never promise coverage.',
    };
  }

  // ───────────────────────────── Review ──────────────────────────────────── //

  private async reviewLoaded(
    ctx: ToolContext,
    loaded: Loaded,
  ): Promise<ToolResult> {
    const missing = missingPrerequisite(
      BOOKING_STEP.REVIEW,
      loaded.draft,
      loaded.facts,
    );
    if (missing) {
      return this.stepOutOfOrder(ctx, loaded, BOOKING_STEP.REVIEW, missing);
    }
    if (!ctx.customerId) {
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.PATIENT_NOT_IDENTIFIED,
        error:
          'No patient is identified for this conversation. Offer to connect the person with the clinic team (request_human_handover).',
      };
    }

    const checked = await this.validate(ctx, loaded);
    if (!checked.ok) {
      const cleared = applySessionPatch(
        loaded.session,
        clearFromPatch(checked.step),
      );
      await this.sessions.patch(
        ctx.tenantId,
        ctx.aiConversationId,
        clearFromPatch(checked.step),
      );
      const view = this.view(loaded, cleared);
      return {
        success: false,
        errorCode: WHATSAPP_BOOKING_ERROR.SELECTION_NO_LONGER_VALID,
        error: checked.reason,
        guidance:
          'Tell the patient briefly what changed and ask again, offering only the options in `next`.',
        next: await this.optionsFor(
          ctx,
          view,
          currentStep(view.draft, view.facts),
          {},
        ),
      };
    }

    // Shown again (the model re-ran the review): the proposal the patient is
    // answering stays the one from the earlier turn. Re-issuing it now would
    // stamp it with THIS turn and make the patient's "yes" read as same-turn.
    if (!loaded.facts.reviewed) {
      await this.issueConfirmation(
        ctx,
        reviewKey(loaded.draft),
        WHATSAPP_REVIEW_TTL_MS,
      );
    }
    return {
      success: true,
      step: BOOKING_STEP.REVIEW,
      stepNumber: stepNumber(BOOKING_STEP.REVIEW),
      totalSteps: BOOKING_STEP_COUNT,
      review: checked.summary,
      guidance:
        'Show this summary in a few short lines and ask the patient to confirm (yes) or say what to change. NOTHING is booked yet. Do NOT call booking_confirm in this reply — only after the patient answers yes.',
    };
  }

  /**
   * Every recorded choice re-checked against live data, in step order. The
   * first that fails names the step the conversation must go back to.
   */
  private async validate(
    ctx: ToolContext,
    loaded: Loaded,
  ): Promise<
    | { ok: true; summary: Record<string, unknown> }
    | { ok: false; step: BookingStep; reason: string }
  > {
    const { draft, branches } = loaded;
    const branch = branches.find((b) => b.id === draft.branchId);
    if (!branch) {
      return { ok: false, step: BOOKING_STEP.BRANCH, reason: 'That branch is no longer available.' };
    }
    const catalog = await this.catalog(loaded);
    const category = categoriesOf(catalog).find((c) => c.id === draft.categoryId);
    if (!category) {
      return { ok: false, step: BOOKING_STEP.CATEGORY, reason: 'That category can no longer be booked at this branch.' };
    }
    const service = servicesIn(catalog, draft.categoryId).find((s) => s.id === draft.serviceId);
    if (!service) {
      return { ok: false, step: BOOKING_STEP.SERVICE, reason: 'That service can no longer be booked at this branch.' };
    }
    const doctor = (await this.doctors(loaded)).find((d) => d.id === draft.staffId);
    if (!doctor) {
      return { ok: false, step: BOOKING_STEP.DOCTOR, reason: 'That doctor no longer provides this service at this branch.' };
    }
    const slot = await this.slotCheck(loaded, draft.startAt!);
    if (!slot.bookable) {
      return {
        ok: false,
        step: BOOKING_STEP.SLOT,
        reason: `That time can no longer be booked (${slot.reasons.join('; ')}).`,
      };
    }

    const [info, customer] = await Promise.all([
      this.discovery
        .branchInfo(branch.id, { tenantId: loaded.tenantId })
        .catch(() => null),
      this.customers
        .findOneOrThrow(loaded.tenantId, ctx.customerId!)
        .catch(() => null),
    ]);
    const zone = safeZone(branch.timezone);
    const local = describeInstant(draft.startAt!, zone);
    const identity = readPatientIdentity(loaded.session);
    return {
      ok: true,
      summary: {
        clinic: info?.clinic.name ?? null,
        branch: branch.name,
        branchAddress: branch.address ?? null,
        category: category.name,
        service: service.name,
        durationMinutes: service.durationMinutes,
        price: service.price,
        priceStatus: service.price == null ? 'NOT_PUBLISHED' : 'PUBLISHED',
        doctor: doctor.name,
        localDate: local?.date ?? null,
        localStartTime12: local?.time12 ?? null,
        timezone: zone,
        insurance: draft.hasInsurance ? 'yes' : 'no',
        patient: customer?.full_name ?? null,
        patientId: identity ? describePatientIdentity(identity) : 'already recorded',
      },
    };
  }

  /** Is `startAt` in the future and free for the chosen doctor and service? */
  private async slotCheck(
    loaded: Loaded,
    startAt: string,
  ): Promise<{ bookable: boolean; reasons: string[] }> {
    const { draft } = loaded;
    const start = new Date(startAt);
    if (!(start.getTime() > Date.now())) {
      return { bookable: false, reasons: ['that time has already passed'] };
    }
    // The shared draft rule (booking-draft-rules.ts, D8): the same check the
    // website's flow and assistant run before recording a time.
    const check = await verifyDraftSlot(
      { discovery: this.discovery, availability: this.availability },
      loaded.tenantId,
      {
        branchId: draft.branchId!,
        staffId: draft.staffId!,
        serviceIds: [draft.serviceId!],
        start,
      },
    );
    return { bookable: check.bookable, reasons: check.reasons };
  }

  // ───────────────────────────── Lookups ─────────────────────────────────── //

  private catalog(loaded: Loaded): Promise<CatalogRow[]> {
    return loaded.draft.branchId
      ? this.discovery.listBranchBookableCatalog(loaded.tenantId, loaded.draft.branchId)
      : Promise.resolve([]);
  }

  /** Doctors at the branch configured for the chosen service — never anyone else. */
  private doctors(loaded: Loaded) {
    const { draft } = loaded;
    if (!draft.branchId || !draft.serviceId) return Promise.resolve([]);
    return this.discovery.listBranchDoctors(loaded.tenantId, draft.branchId, {
      serviceIds: [draft.serviceId],
      configuredOnly: true,
    });
  }

  private cityOptions(branches: BranchWithCity[]): BookingOption[] {
    const seen = new Map<string, BookingOption>();
    for (const b of branches) {
      if (!b.city_id || seen.has(b.city_id)) continue;
      const name = b.city?.name_en || b.city?.name_ar || 'City';
      seen.set(b.city_id, {
        id: b.city_id,
        name,
        ...(b.city?.name_ar && b.city.name_ar !== name ? { detail: b.city.name_ar } : {}),
      });
    }
    return [...seen.values()];
  }

  private zone(loaded: Loaded): string {
    const branch =
      loaded.branches.find((b) => b.id === loaded.draft.branchId) ??
      loaded.branches[0];
    return safeZone(branch?.timezone);
  }

  private localTime(loaded: Loaded, iso: string): Record<string, unknown> {
    const local = describeInstant(iso, this.zone(loaded));
    return local
      ? { localDate: local.date, localStartTime12: local.time12 }
      : { startAt: iso };
  }

  private async persistInsurance(
    tenantId: string,
    customerId: string,
    hasInsurance: boolean,
  ): Promise<void> {
    try {
      const customer = await this.customers.findOneOrThrow(tenantId, customerId);
      if ((customer.has_health_insurance ?? null) === hasInsurance) return;
      await this.customers.setInsuranceStatus(tenantId, customerId, hasInsurance);
    } catch (err) {
      this.logger.warn(
        `could not persist insurance status for customer ${customerId}: ${this.msg(err)}`,
      );
    }
  }

  /**
   * The record this booking goes on, with the ID given in this chat settled
   * against the clinic's patients and the chat's own WhatsApp number
   * (`CustomerService.resolveWhatsappBookingPatient`). Never fails the booking:
   * on an error it stays on the record the chat is bound to, with the staff note.
   */
  private async bookingPatient(
    ctx: ToolContext,
    boundCustomerId: string,
    session: AiSession,
  ): Promise<
    Awaited<ReturnType<CustomerService['resolveWhatsappBookingPatient']>> & {
      phone?: string;
    }
  > {
    const onBound = {
      customerId: boundCustomerId,
      identityOnRecord: true,
      phoneOnRecord: true,
      rebind: false,
      trusted: true,
    };
    const identity = readPatientIdentity(session);
    if (!identity) return onBound;
    try {
      const phone = await whatsappChatPhone(
        this.dataSource,
        ctx.tenantId,
        ctx.aiConversationId,
      );
      const resolved = await this.customers.resolveWhatsappBookingPatient(
        ctx.tenantId,
        boundCustomerId,
        identity,
        phone,
      );
      return { ...resolved, phone };
    } catch {
      // No error detail: a database message can quote the value it refused.
      this.logger.warn(`could not save the ID of customer ${boundCustomerId}`);
      return { ...onBound, identityOnRecord: false };
    }
  }
}

// ──────────────────────────────── Helpers ────────────────────────────────── //

const EMPTY_GUIDANCE: Record<BookingStep, string> = {
  CLINIC:
    'This WhatsApp number books this clinic only; other clinics cannot be booked or discussed here.',
  LOCATION:
    'The clinic has no active branch to book. Say so and offer the clinic team (request_human_handover).',
  BRANCH:
    'The clinic has no active branch to book. Say so and offer the clinic team (request_human_handover).',
  CATEGORY:
    'Nothing can be booked online at this branch right now. Offer another branch (booking_get_options step BRANCH) or the clinic team.',
  SERVICE:
    'Nothing in this category can be booked here right now. Offer another category (booking_get_options step CATEGORY).',
  DOCTOR:
    'No doctor provides this service here right now. Offer another service (booking_get_options step SERVICE) or the clinic team.',
  SLOT: '',
  INSURANCE: '',
  IDENTITY: '',
  REVIEW: '',
  CONFIRM: '',
};

/** The session patch that brings a stored booking back in line with the clinic as it is now. */
export function reconcilePatch(
  tenantId: string,
  session: AiSession,
  branches: { id: string }[],
): SessionPatch {
  const only = branches.length === 1 ? branches[0].id : undefined;
  if (session.selectedClinicId !== tenantId) {
    return startOverPatch(tenantId, only);
  }
  const branchId = session.selectedBranchId || undefined;
  if (branchId && !branches.some((b) => b.id === branchId)) {
    return only
      ? selectionPatch(BOOKING_STEP.BRANCH, only)
      : clearFromPatch(BOOKING_STEP.BRANCH);
  }
  if (!branchId && only) return selectionPatch(BOOKING_STEP.BRANCH, only);
  return {};
}

/** Leaving a branch or city: the service they had is applied again where it is offered. */
function rememberService(draft: BookingDraft): SessionPatch {
  return draft.serviceId ? { wantedServiceId: draft.serviceId } : {};
}

function categoryIdOf(row: Pick<CatalogRow, 'mainCategoryId'>): string {
  return row.mainCategoryId ?? UNCATEGORIZED_CATEGORY_ID;
}

function distinctCityIds(branches: { city_id?: string | null }[]): string[] {
  return [
    ...new Set(
      branches.map((b) => b.city_id).filter((c): c is string => !!c),
    ),
  ];
}

/** Main categories with at least one bookable service, in the catalog's order. */
export function categoriesOf(
  catalog: CatalogRow[],
): { id: string; name: string; serviceCount: number }[] {
  const byId = new Map<string, { id: string; name: string; serviceCount: number }>();
  for (const row of catalog) {
    const id = categoryIdOf(row);
    const entry = byId.get(id) ?? {
      id,
      name: row.mainCategoryName ?? 'Other services',
      serviceCount: 0,
    };
    entry.serviceCount += 1;
    byId.set(id, entry);
  }
  return [...byId.values()];
}

/** The catalog rows of one main category (or of the uncategorised group). */
export function servicesIn(
  catalog: CatalogRow[],
  categoryId: string | undefined,
): CatalogRow[] {
  if (!categoryId) return [];
  return catalog.filter((row) => categoryIdOf(row) === categoryId);
}

function priceText(price: number | null): string {
  return price == null ? 'price not published' : `price ${price}`;
}

function sameInstant(a: string, b: string): boolean {
  return new Date(a).getTime() === new Date(b).getTime();
}

/** The city of the branch nearest to a shared location pin (branches without a map point are skipped). */
function nearestBranchCity(
  branches: BranchWithCity[],
  lat: number,
  lng: number,
): string | undefined {
  let best: { cityId: string; d: number } | undefined;
  for (const b of branches) {
    if (b.latitude == null || b.longitude == null || !b.city_id) continue;
    const d = haversineKm(lat, lng, Number(b.latitude), Number(b.longitude));
    if (!best || d < best.d) best = { cityId: b.city_id, d };
  }
  return best?.cityId;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
