import { Injectable } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';
import { AppointmentSource } from '../../entities/enums';
import type { Customer } from '../../entities/CRM/Customer';
import { AppointmentsService } from '../appointment/appointment.service';
import {
  APPOINTMENT_AUDIT_ACTION,
  AppointmentAuditService,
} from '../appointment/appointment-audit.service';
import { CreateAppointmentDto } from '../appointment/dto/create-appointment.dto';
import { CustomerService } from '../crm/customer.service';
import { PaymentLinkService } from '../payments/payment-link.service';
import { PublicDiscoveryService } from '../public-discovery/public-discovery.service';
import {
  checkDoctorChoice,
  DRAFT_SLOT_REFUSAL,
  verifyDraftSlot,
} from './booking-draft-rules';
import {
  AvailabilityService,
  PublicAvailabilityWindow,
  PublicShift,
} from '../scheduling/availability.service';
import { WhatsappBotActorService } from '../whatsapp/whatsapp-bot-actor.service';
import { runAsBotActor } from '../whatsapp/bot-actor-run';
import {
  anyDoctorSelectedPatch,
  anyDoctorSlotSelectedPatch,
  branchSelectedPatch,
  clinicSelectedPatch,
  doctorSelectedPatch,
  servicesSelectedAnyDoctorPatch,
  servicesSelectedPatch,
  slotSelectedPatch,
} from './public-booking-selection';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { AiSession } from '../ai-orchestrator/ai-channel.constants';

import {
  PublicBookingContext,
  PublicBookingContextService,
  type RequireContextOptions,
} from './public-booking-context.service';
import { resolveZone } from '../scheduling/timezone.util';
import { UNCATEGORIZED_CATEGORY_ID } from '../services/branch-catalog';

/**
 * What a list call is narrowed by. `'selection'` (the default): services by the selected doctor,
 * doctors by the selected services. `'branch'`: the whole branch, for whichever of the two the
 * patient chooses first.
 */
export type PublicBookingListScope = 'selection' | 'branch';

/** One main category of the booking sheet's category step. */
export interface PublicBookingCategory {
  /** A `service_categories` id, or {@link UNCATEGORIZED_CATEGORY_ID}. */
  id: string;
  /** `null` for {@link UNCATEGORIZED_CATEGORY_ID}: the client has the localized label. */
  name: string | null;
  /** Bookable services under it, for the same branch and doctor scope. */
  serviceCount: number;
}

/** A guest principal shaped exactly like the WS gateway's own (never
 *  elevated — `roles`/`permissions` stay empty). */
export interface GuestPrincipal {
  id: string;
  tenantId: string;
  roles: string[];
  permissions: string[];
  guest: true;
}

export interface ConfirmBookingInput {
  fullName: string;
  phone: string;
  email?: string;
  hasInsurance?: boolean;
  notes?: string;
}

/**
 * Spec 022 (T041) — what {@link PublicBookingFlowService.confirmForSubject} returns: the public
 * booking result plus the clinic-side ids the verified-patient path links to its account. The
 * legacy `/public/booking/confirm` route returns `booking` only, byte-identical to before.
 */
export interface ConfirmedSubjectBooking {
  booking: ConfirmedBooking;
  tenantId: string;
  customerId: string;
}

export interface ConfirmedBooking {
  appointmentId: string;
  status: string;
  paymentStatus: string;
  startAt: Date;
  endAt: Date;
  /** IANA zone the appointment's wall-clock time is read in (the branch's; Asia/Riyadh by default). */
  timezone: string;
  totalAmount: number | null;
  currency: string;
  hasInsurance: boolean;
  paymentLink?: {
    token: string;
    amount: number;
    currency: string;
    expiresAt?: string;
    /** The durable public page the patient opens to pay (`/pay/{token}`); absent where the deployment cannot complete a patient payment there. */
    payUrl?: string;
  };
}

/**
 * Spec 014 (Clinic Platform Completion) — T066/T067 (S4, FR-P003–FR-P015).
 * The deterministic (non-AI) counterpart to `AiToolDispatchService`'s
 * `select_*`/`book_public_appointment` tools — same validation rules, same
 * write path (`AppointmentsService.create` under the clinic's bot actor),
 * so both booking paths converge on one outcome for identical selections
 * (FR-P003). Every selection is validated against LIVE data before being
 * recorded (`PublicBookingContextService.patchSelection` is a recorder, not
 * a validator) — reusing `PublicDiscoveryService`'s eligibility predicate
 * verbatim, never a second one.
 */
@Injectable()
export class PublicBookingFlowService {
  constructor(
    private readonly bookingContext: PublicBookingContextService,
    private readonly discovery: PublicDiscoveryService,
    private readonly availabilityService: AvailabilityService,
    private readonly customers: CustomerService,
    private readonly appointments: AppointmentsService,
    private readonly paymentLinks: PaymentLinkService,
    private readonly botActor: WhatsappBotActorService,
    private readonly tenantContext: TenantContextService,
    private readonly audit: AppointmentAuditService,
  ) {}

  async getSelection(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
  ): Promise<AiSession> {
    return this.bookingContext.getSelection(
      guestTenantId,
      conversationId,
      principal,
    );
  }

  /**
   * FR-P004 — selecting a clinic that isn't publicly bookable (opted out,
   * unapproved, deactivated, unknown id) fails the SAME uniform way
   * `resolveTenantFromBranch` already fails for a branch — no separate
   * existence oracle for clinic ids.
   */
  async selectClinic(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    clinicId: string,
  ): Promise<void> {
    const detail = await this.discovery.clinicDetail(clinicId).catch(() => {
      throw this.notFound();
    });
    const only = detail.branches.length === 1 ? detail.branches[0] : undefined;

    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      clinicSelectedPatch(clinicId, only?.id),
    );
  }

  async selectBranch(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    branchId: string,
  ): Promise<void> {
    const owner = await this.bookingContext.resolveTenantFromBranch(branchId);
    const session = await this.bookingContext.getSelection(
      guestTenantId,
      conversationId,
      principal,
    );
    if (session.selectedClinicId && session.selectedClinicId !== owner) {
      throw this.notFound();
    }

    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      branchSelectedPatch(owner, branchId),
    );
  }

  /**
   * The services to choose from. Once a specific doctor is selected (a doctor's own "Book"
   * button, or a doctor chosen first) only the services ASSIGNED to that doctor in the clinic's
   * team configuration are returned — never every branch service as a fallback, so a doctor
   * with no assignments yields an empty list. `scope: 'branch'` lists the whole branch instead:
   * the sheet asks for it when the service is chosen BEFORE the doctor, where picking a service
   * the doctor does not perform clears that doctor ({@link selectService}).
   *
   * Only BOOKABLE services are listed (D8, the rule WhatsApp's catalogue applies): a service no
   * doctor at this branch is configured for, or one with a variable price or no duration, cannot
   * be selected ({@link selectService} refuses it with its `unbookableReason`), so offering it
   * only led the patient into that refusal.
   *
   * `categoryId` narrows the list to one main category (see {@link listCategories}); each
   * service carries its `mainCategory` and `subcategory` either way.
   */
  async listServices(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    scope: PublicBookingListScope = 'selection',
    categoryId?: string,
  ) {
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'branch',
    );
    return this.discovery.listBranchServices(ctx.tenantId, ctx.branchId, {
      byCategory: true,
      bookableOnly: true,
      ...this.doctorScope(ctx, scope),
      ...(categoryId ? { mainCategoryId: categoryId } : {}),
    });
  }

  /**
   * The booking sheet's category step: the clinic's MAIN categories that hold at least one
   * service the patient could book here (same branch, same doctor scope, same bookability rule
   * as {@link listServices}), in the clinic's order, uncategorised services last as
   * {@link UNCATEGORIZED_CATEGORY_ID}. Derived from that one list, so a category is never shown
   * that opens onto an empty or unbookable service list.
   */
  async listCategories(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    scope: PublicBookingListScope = 'selection',
  ): Promise<PublicBookingCategory[]> {
    const services = await this.listServices(
      guestTenantId,
      conversationId,
      principal,
      scope,
    );
    const groups = new Map<string, PublicBookingCategory>();
    let uncategorised = 0;
    for (const service of services) {
      const main = service.mainCategory;
      if (!main) {
        uncategorised += 1;
        continue;
      }
      const group = groups.get(main.id) ?? {
        id: main.id,
        name: main.name,
        serviceCount: 0,
      };
      group.serviceCount += 1;
      groups.set(main.id, group);
    }
    return [
      ...groups.values(),
      ...(uncategorised > 0
        ? [
            {
              id: UNCATEGORIZED_CATEGORY_ID,
              name: null,
              serviceCount: uncategorised,
            },
          ]
        : []),
    ];
  }

  /** The doctor a list is narrowed to: the selected one, unless the whole branch is asked for. */
  private doctorScope(
    ctx: PublicBookingContext,
    scope: PublicBookingListScope,
  ): { staffId?: string } {
    return scope === 'selection' && ctx.doctorMode !== 'ANY' && ctx.staffId
      ? { staffId: ctx.staffId }
      : {};
  }

  /**
   * `categoryId` (the sheet's category step): every service must sit under that main category —
   * checked here against the database, recorded with the services, and enforced again by the
   * booking write at confirm (`mainCategoryId`). Without it (older clients, the assistant) any
   * offered category is accepted and none is recorded.
   */
  async selectService(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    serviceIds: string[],
    categoryId?: string,
  ): Promise<void> {
    if (serviceIds.length === 0)
      throw this.unprocessable('At least one service is required.');

    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'branch',
    );
    // Exact lookup of the chosen ids (never cut by the list cap).
    const offered = await this.discovery.listBranchServices(
      ctx.tenantId,
      ctx.branchId,
      { serviceIds, byCategory: true },
    );
    const offeredIds = new Set(offered.map((s) => s.id));
    if (serviceIds.some((id) => !offeredIds.has(id))) {
      throw this.unprocessable(
        'One or more of those services are not offered at the selected branch.',
      );
    }
    if (
      categoryId &&
      offered.some(
        (s) => (s.mainCategory?.id ?? UNCATEGORIZED_CATEGORY_ID) !== categoryId,
      )
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'One or more of those services do not belong to the selected category.',
        publicContext: { reason: 'CATEGORY_MISMATCH', categoryId },
      });
    }
    // D8: the bookability rule WhatsApp's catalogue already applies, so the
    // website stops here instead of failing at the doctor or booking step.
    const unbookable = offered.filter((s) => s.bookable === false);
    if (unbookable.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'One or more of those services cannot be booked online.',
        publicContext: {
          unbookable: unbookable.map((s) => ({
            serviceId: s.id,
            reason: s.unbookableReason,
          })),
        },
      });
    }

    // "Any available doctor" survives a service change; the doctor assigned to the old time does not.
    if (ctx.doctorMode === 'ANY') {
      await this.bookingContext.patchSelection(
        guestTenantId,
        conversationId,
        servicesSelectedAnyDoctorPatch(serviceIds, categoryId),
      );
      return;
    }

    const keepDoctor =
      !ctx.staffId ||
      (
        await this.discovery.listBranchDoctors(ctx.tenantId, ctx.branchId, {
          serviceIds,
          configuredOnly: true,
        })
      ).some((d) => d.id === ctx.staffId);

    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      servicesSelectedPatch(serviceIds, keepDoctor, categoryId),
    );
  }

  /**
   * FR-P003 — the same `listBranchDoctors` call the AI conversational flow's
   * `list_branch_doctors` / `select_doctor` make, narrowed to the selected
   * services by the rule `AppointmentsService.create` enforces. Neither path can
   * offer a provider the write would refuse.
   */
  async listDoctors(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    scope: PublicBookingListScope = 'selection',
  ) {
    // `scope: 'branch'` — every bookable doctor at the branch, for choosing the doctor FIRST.
    if (scope === 'branch') {
      const ctx = await this.requireContext(
        guestTenantId,
        conversationId,
        principal,
        'branch',
      );
      return this.discovery.listBranchDoctors(ctx.tenantId, ctx.branchId);
    }
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'service',
    );
    return this.discovery.listBranchDoctors(ctx.tenantId, ctx.branchId, {
      serviceIds: ctx.serviceIds,
      configuredOnly: true,
    });
  }

  /**
   * A specific doctor — after the service (the usual order) or BEFORE it (a doctor's own
   * "Book" button). The doctor must be bookable at the selected branch. Services already chosen
   * are kept only when the doctor is assigned every one of them; otherwise they are cleared and
   * the patient picks again from this doctor's own services. The session therefore never holds
   * a doctor/service pair the clinic did not configure, and confirm re-checks it regardless.
   */
  async selectDoctor(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    staffId: string,
  ): Promise<void> {
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'branch',
    );
    // The shared rule (booking-draft-rules.ts, D8); clearing services the
    // doctor does not perform is this channel's UX.
    const choice = await checkDoctorChoice(
      { discovery: this.discovery },
      ctx.tenantId,
      ctx.branchId,
      staffId,
      ctx.serviceIds,
    );
    if (!choice.atBranch) {
      throw this.unprocessable(
        'That doctor is not available for online booking at this branch.',
      );
    }

    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      doctorSelectedPatch(staffId, choice.performsServices),
    );
  }

  /**
   * Spec 022 (T040) — "any available doctor". Recorded only when at least one doctor at the
   * branch can perform the selected services (the same `listBranchDoctors` predicate a specific
   * pick must pass); the doctor itself is assigned when a time is chosen.
   */
  async selectAnyDoctor(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
  ): Promise<void> {
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'service',
    );
    const doctors = await this.discovery.listBranchDoctors(
      ctx.tenantId,
      ctx.branchId,
      { serviceIds: ctx.serviceIds, configuredOnly: true },
    );
    if (doctors.length === 0) {
      throw this.unprocessable(
        'No doctor at this branch is available for the selected services.',
      );
    }
    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      anyDoctorSelectedPatch(),
    );
  }

  async availability(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    fromDate: string,
    toDate: string,
  ): Promise<{
    timezone: string;
    slots: PublicAvailabilityWindow[];
    /** The shifts those times belong to: the only grouping a client may show. */
    shifts: PublicShift[];
  }> {
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'doctor',
      { allowAnyDoctor: true },
    );

    const slotMinutes = await this.selectedMinutes(ctx);

    if (ctx.doctorMode === 'ANY') {
      const staffIds = await this.eligibleDoctorIds(ctx);
      const { timezone, windows, shifts } =
        await this.availabilityService.publicWindowsAnyStaff(ctx.tenantId, {
          branchId: ctx.branchId,
          staffIds,
          fromDate,
          toDate,
          slotMinutes: slotMinutes > 0 ? slotMinutes : undefined,
          notBefore: new Date(),
        });
      return { timezone, slots: windows, shifts };
    }

    const { timezone, windows, shifts } =
      await this.availabilityService.publicWindows(ctx.tenantId, {
        branchId: ctx.branchId,
        staffId: ctx.staffId!,
        fromDate,
        toDate,
        slotMinutes: slotMinutes > 0 ? slotMinutes : undefined,
        // Never offer a time that has already started — confirm would refuse it.
        notBefore: new Date(),
      });
    return { timezone, slots: windows, shifts };
  }

  async selectSlot(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    startAt: string,
  ): Promise<void> {
    const start = new Date(startAt);
    if (Number.isNaN(start.getTime())) {
      throw this.unprocessable('startAt must be a valid ISO-8601 timestamp.');
    }
    // Refuse a past time HERE, not five steps later at confirm (which re-checks
    // it anyway): the patient would otherwise fill in their details first.
    if (start.getTime() <= Date.now()) {
      throw this.unprocessable(
        'That time has already passed. Please choose a later time.',
      );
    }
    // Requires a doctor first: a time means nothing without whose calendar it is.
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'doctor',
      { allowAnyDoctor: true },
    );

    // Spec 022 (T040) — "any available doctor": assign one now, deterministically, among the
    // eligible doctors free for the whole selected duration. Confirm re-validates the doctor
    // inside the booking transaction; the overlap constraint stays the final guard.
    if (ctx.doctorMode === 'ANY') {
      const minutes = await this.selectedMinutes(ctx);
      const end = new Date(start.getTime() + Math.max(minutes, 1) * 60_000);
      const staffId = await this.availabilityService.pickStaffForWindow(
        ctx.tenantId,
        ctx.branchId,
        await this.eligibleDoctorIds(ctx),
        start,
        end,
      );
      if (!staffId) {
        throw new AppError(ErrorCode.SLOT_ALREADY_BOOKED, {
          message:
            'That time is no longer available with any doctor. Please choose another time.',
        });
      }
      await this.bookingContext.patchSelection(
        guestTenantId,
        conversationId,
        anyDoctorSlotSelectedPatch(startAt, staffId),
      );
      return;
    }

    // A specific doctor: the shared draft rule (booking-draft-rules.ts, D8) —
    // the services still bookable with this doctor here, and a time the
    // shared engine would offer for their whole duration. Confirm re-validates.
    const check = await verifyDraftSlot(
      { discovery: this.discovery, availability: this.availabilityService },
      ctx.tenantId,
      {
        branchId: ctx.branchId,
        staffId: ctx.staffId!,
        serviceIds: ctx.serviceIds,
        start,
      },
    );
    if (!check.bookable) {
      if (check.refusal === DRAFT_SLOT_REFUSAL.SERVICE_NOT_BOOKABLE) {
        throw this.unprocessable(
          'The selected service can no longer be booked with this doctor at this branch. Please choose the service or doctor again.',
        );
      }
      throw new AppError(ErrorCode.SLOT_ALREADY_BOOKED, {
        message:
          'That time is no longer available. Please choose another time.',
      });
    }

    await this.bookingContext.patchSelection(
      guestTenantId,
      conversationId,
      slotSelectedPatch(startAt),
    );
  }

  /**
   * FR-P015/T067 — creates the appointment for an anonymous visitor. Takes
   * NO resource ids from the caller — clinic, branch, service, doctor and
   * time all come from the server-validated session. Reuses
   * `AppointmentsService.create` verbatim, which re-runs every check
   * transactionally, so a selection that went stale during the flow fails
   * at commit rather than booking wrongly. Runs under the clinic's
   * least-privilege bot actor, in that clinic's OWN tenant context — the
   * guest principal never touches the write path.
   */
  async confirm(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    input: ConfirmBookingInput,
  ): Promise<ConfirmedBooking> {
    const { booking } = await this.confirmForSubject(
      guestTenantId,
      conversationId,
      principal,
      input,
    );
    return booking;
  }

  /**
   * Spec 022 (T041) — the one booking write behind both confirm routes: the legacy anonymous
   * `/public/booking/confirm` (subject typed by the visitor) and the verified-patient
   * `/patient/bookings/confirm` (subject taken from the patient account). Same eligibility,
   * same customer resolution, same `AppointmentsService.create` under the clinic's bot actor,
   * same audit and payment-link rules; it also returns the clinic and customer it booked for.
   *
   * `resolveCustomer` (T052) replaces the default clinic-record lookup for a subject that is not
   * the person on the phone — a verified patient's family member. It runs in the same place,
   * under the clinic's bot actor with the booked clinic's id, so everything after it is unchanged.
   */
  async confirmForSubject(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    input: ConfirmBookingInput,
    resolveCustomer?: (tenantId: string) => Promise<Customer>,
  ): Promise<ConfirmedSubjectBooking> {
    const ctx = await this.requireContext(
      guestTenantId,
      conversationId,
      principal,
      'book',
    );
    const hasInsurance = input.hasInsurance === true;
    let customerId: string | undefined;

    const appt = await runAsBotActor(
      this.botActor,
      this.tenantContext,
      ctx.tenantId,
      async (bot) => {
        const customer = resolveCustomer
          ? await resolveCustomer(ctx.tenantId)
          : await this.customers.findOrCreateForBooking(ctx.tenantId, {
              fullName: input.fullName,
              phone: input.phone,
              email: input.email,
            });

        customerId = customer.id;

        // Bind the customer server-side so nothing later can retarget the
        // booking at someone else's record.
        await this.bookingContext.patchSelection(
          guestTenantId,
          conversationId,
          {
            bookingCustomerId: customer.id,
          },
        );

        const dto: CreateAppointmentDto = {
          branchId: ctx.branchId,
          customerId: customer.id,
          staffId: ctx.staffId!,
          startAt: ctx.startAt!,
          serviceIds: ctx.serviceIds,
          ...(ctx.mainCategoryId ? { mainCategoryId: ctx.mainCategoryId } : {}),
          notes: input.notes,
          source: AppointmentSource.PUBLIC_AI,
          hasInsurance,
        };
        return this.appointments.create(ctx.tenantId, bot.id, dto);
      },
    );

    // T071 (FR-P015) — `AppointmentCreatedEvent` already fires from `create()`
    // above; this is the domain-specific attribution record, following
    // `AppointmentAuditService`'s existing pattern (`patient-cancellation.service.ts`,
    // `patient-reschedule.service.ts` call it the same way). Best-effort: a
    // logging failure never blocks a booking that already succeeded.
    await this.audit.record(
      APPOINTMENT_AUDIT_ACTION.BOOKED_PUBLICLY,
      ctx.tenantId,
      appt.id,
      {
        source: AppointmentSource.PUBLIC_AI,
        hasInsurance,
      },
      // Branch context; the visitor is anonymous, so there is no actor.
      { branchId: appt.branch?.id ?? null },
    );

    const paymentLink = hasInsurance
      ? undefined
      : await this.paymentLinks.createIfDue(ctx.tenantId, appt);

    return {
      tenantId: ctx.tenantId,
      customerId: appt.customer?.id ?? customerId!,
      booking: {
        appointmentId: appt.id,
        status: appt.status,
        paymentStatus: appt.payment_status,
        startAt: appt.start_at,
        endAt: appt.end_at,
        timezone: resolveZone(appt.booked_timezone, appt.branch?.timezone),
        totalAmount: appt.total_amount ?? null,
        currency: appt.currency,
        hasInsurance,
        ...(paymentLink ? { paymentLink } : {}),
      },
    };
  }

  /**
   * Total duration of the selected services at the selected branch — the size
   * of one booking. The shared resolver both AI assistants use, so the widget,
   * the website bot and the WhatsApp bot size a slot identically.
   */
  private async selectedMinutes(ctx: PublicBookingContext): Promise<number> {
    const { minutes } = await this.discovery.serviceSelection(
      ctx.tenantId,
      ctx.branchId,
      ctx.serviceIds,
    );
    return minutes;
  }

  /** The doctors "any available doctor" may assign: exactly those a specific pick could choose. */
  private async eligibleDoctorIds(
    ctx: PublicBookingContext,
  ): Promise<string[]> {
    const doctors = await this.discovery.listBranchDoctors(
      ctx.tenantId,
      ctx.branchId,
      { serviceIds: ctx.serviceIds, configuredOnly: true },
    );
    return doctors.map((d) => d.id);
  }

  private async requireContext(
    guestTenantId: string,
    conversationId: string,
    principal: GuestPrincipal,
    need: 'clinic' | 'branch' | 'service' | 'doctor' | 'slot' | 'book',
    opts: RequireContextOptions = {},
  ): Promise<PublicBookingContext> {
    return this.bookingContext.requireContext(
      guestTenantId,
      conversationId,
      principal,
      need,
      opts,
    );
  }

  private notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, {
      message: 'This clinic is not available for online booking.',
    });
  }

  private unprocessable(message: string): AppError {
    return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message });
  }
}
