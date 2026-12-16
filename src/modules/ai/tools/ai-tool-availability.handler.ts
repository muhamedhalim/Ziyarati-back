import { randomUUID } from 'node:crypto';
import { AppError } from '../../../common/errors';
import {
  DAY_REASON,
  DayWindows,
  PUBLIC_AVAILABILITY_HORIZON_DAYS,
} from '../../scheduling/availability.service';
import { safeZone, zonedYmd } from '../../scheduling/timezone.util';
import { AI_CHANNEL } from '../../ai-orchestrator/ai-channel.constants';
import type { ToolResult } from './ai-tool-args';
import {
  AiToolHandlerBase,
  type AiToolHandlerCore,
  type AiToolHandlerDeps,
  requirePublicContext,
} from './ai-tool-handler.base';
import type { DataSource } from 'typeorm';
import type { AvailabilityService } from '../../scheduling/availability.service';
import type { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import type { PublicBookingContextService } from '../../public-booking/public-booking-context.service';
import type { ToolContext } from './ai-tool-dispatch.service';

/** Days searched when the model gives no `daysAhead` — a week reads naturally. */
export const DEFAULT_AVAILABILITY_DAYS = 7;

/**
 * How many days WITH slots to collect before stopping.
 *
 * Three is enough to give a patient a real choice and short enough that a
 * booked-out doctor does not cost the full 14-day horizon on every question.
 */
export const MAX_ALTERNATIVE_DAYS = 3;

/**
 * Outcomes the TOOL decides before or around the engine — never a guess about
 * the doctor, always a statement about the request or the lookup itself.
 */
export const AVAILABILITY_TOOL_REASON = {
  DATE_IN_PAST: 'date_in_past',
  BEYOND_BOOKING_HORIZON: 'beyond_booking_horizon',
  NO_AVAILABILITY: 'no_availability',
} as const;

/** Refusals that happen before any time is computed. */
export const AVAILABILITY_ERROR_CODE = {
  SERVICE_REQUIRED: 'SERVICE_REQUIRED',
  SERVICE_NOT_OFFERED: 'SERVICE_NOT_OFFERED',
  SERVICE_NOT_OFFERED_BY_DOCTOR: 'SERVICE_NOT_OFFERED_BY_DOCTOR',
  SERVICE_DURATION_UNKNOWN: 'SERVICE_DURATION_UNKNOWN',
  AVAILABILITY_LOOKUP_FAILED: 'AVAILABILITY_LOOKUP_FAILED',
} as const;

/**
 * Plain-language explanation of each reason.
 *
 * These exist so the model states the ACTUAL cause instead of collapsing every
 * empty day into "the doctor is unavailable". Deliberately English: the model
 * translates into the patient's language, and non-ASCII text costs roughly 1.5x
 * in the prompt budget for no gain.
 */
export const AVAILABILITY_REASON_TEXT: Record<string, string> = {
  [DAY_REASON.NOT_WORKING_THAT_DAY]:
    'The doctor is not rostered to work that day.',
  [DAY_REASON.SCHEDULE_UNKNOWN]:
    "This staff member's working hours have not been set up, so their availability is UNKNOWN. Do not guess or state any hours; tell the patient the clinic will confirm.",
  [DAY_REASON.NOT_AT_BRANCH]:
    'This doctor does not work at this branch at all. Do not offer days here; offer another doctor at this branch, or the branch where this doctor works.',
  [DAY_REASON.FULLY_BOOKED]:
    'The doctor works that day but every slot is already taken.',
  [DAY_REASON.HOLIDAY]: 'The clinic is closed that day for a holiday.',
  [DAY_REASON.TIME_OFF]: 'The doctor is on leave that day.',
  [DAY_REASON.STAFF_INACTIVE]:
    'This doctor is not currently taking bookings at all.',
  [DAY_REASON.NO_GAP_LONG_ENOUGH]:
    'The doctor has free time that day, but no single gap long enough for the selected service.',
  [DAY_REASON.DAY_ALREADY_PAST]:
    "That day's working hours have already finished.",
  [AVAILABILITY_TOOL_REASON.DATE_IN_PAST]:
    'The requested date has already passed.',
  [AVAILABILITY_TOOL_REASON.BEYOND_BOOKING_HORIZON]: `Online booking opens only ${PUBLIC_AVAILABILITY_HORIZON_DAYS} days ahead, so that date cannot be booked yet.`,
  [AVAILABILITY_TOOL_REASON.NO_AVAILABILITY]:
    'There are no bookable times on that day.',
};

/**
 * Reasons that hold for EVERY day, not just the one asked about. Searching
 * forward for them only repeats the same answer up to 14 times, so the forward
 * search is skipped.
 */
const PERMANENT_REASONS: ReadonlySet<string> = new Set([
  DAY_REASON.STAFF_INACTIVE,
  DAY_REASON.SCHEDULE_UNKNOWN,
  DAY_REASON.NOT_AT_BRANCH,
]);

/** What an availability tool hands back to the model. */
export interface AvailabilityAnswer {
  timezone: string;
  requestedDate?: string;
  appointmentMinutes?: number;
  days: AvailabilityDay[];
  nextAvailable: AvailabilityDay[];
  slotCount: number;
  requestedDayReason?: string;
  requestedDayExplanation?: string;
  guidance: string;
}

interface AvailabilityDay {
  date: string;
  slots: {
    startAt: string;
    localTime: string;
    /** Only for whole free WINDOWS (no service length known — staff use). */
    endAt?: string;
    localEndTime?: string;
  }[];
}

/** Everything one availability question needs, resolved server-side. */
export interface AvailabilityRequest {
  tenantId: string;
  branchId: string;
  staffId: string;
  /** Length of the appointment being booked; undefined = whole free windows. */
  serviceMinutes?: number;
}

/** What this handler uses (audit P-05). */
export type AvailabilityToolDeps = AiToolHandlerCore &
  Pick<
    AiToolHandlerDeps,
    'availability' | 'dataSource' | 'discovery' | 'bookingContext'
  >;
/**
 * THE availability tool — one implementation behind BOTH chatbots:
 *
 *  - `search_public_availability` (website / marketplace assistant), and
 *  - `check_availability` (WhatsApp assistant, and the staff Dashboard Assistant).
 *
 * The two tools used to be separate code paths that agreed on the fallback
 * search but not on what they searched: the website sized slots from the
 * selected service and went through `publicRangeAvailability`, while WhatsApp
 * called the engine directly with whatever slot length the MODEL chose to send
 * (usually none — so it got whole 10:00–20:00 windows reduced to their start
 * time and invented the rest), never checked the doctor/branch pairing, and
 * never checked the service against the branch or the doctor.
 *
 * Now the only thing that differs between the channels is WHERE the ids come
 * from (the server-side booking session for a guest; the tool arguments, scoped
 * to the conversation's own tenant, for WhatsApp/staff). Everything after that —
 * the service-duration rule, the engine call (`AvailabilityService.rangeWindows`),
 * the horizon, past dates, the forward search, the reason vocabulary, the
 * failure handling — is this one class.
 */
export class AvailabilityToolHandler extends AiToolHandlerBase {
  private readonly availability: AvailabilityService;
  private readonly dataSource: DataSource;
  private readonly discovery: PublicDiscoveryService;
  private readonly bookingContext: PublicBookingContextService;

  constructor(deps: AvailabilityToolDeps) {
    super(deps);
    this.availability = deps.availability;
    this.dataSource = deps.dataSource;
    this.discovery = deps.discovery;
    this.bookingContext = deps.bookingContext;
  }

  /** Resolves the booking context, turning a missing step into model-readable guidance. */
  requirePublicContext(ctx: ToolContext, need: 'branch' | 'doctor' | 'book') {
    return requirePublicContext(this.bookingContext, ctx, need);
  }
  async answer(
    ctx: ToolContext,
    toolName: string,
    keyPrefix: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const date = this.str(args.date);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return {
        success: false,
        error:
          'date must be YYYY-MM-DD, resolved from the date in the context block.',
      };
    }

    const resolved = await this.resolveRequest(ctx, args);
    if ('error' in resolved) return resolved.error;
    const req = resolved;

    return this.run(
      ctx,
      toolName,
      `${keyPrefix}:${randomUUID()}`,
      args,
      async () => {
        let result: AvailabilityAnswer;
        try {
          result = await this.search(req, date, args.daysAhead);
        } catch (err) {
          // A definite refusal (unknown doctor/branch, bad range) is an
          // answer; anything else is a FAILED LOOKUP, which says nothing at all
          // about the doctor. It used to reach the model as "Unknown execution
          // outcome", which it relayed as "the doctor is unavailable".
          if (err instanceof AppError && err.statusCode < 500) throw err;
          this.logger.warn(
            `availability lookup failed (branch=${req.branchId}, staff=${req.staffId}): ${err instanceof Error ? err.message : String(err)}`,
          );
          return {
            toolResult: lookupFailed(),
            resultJson: {
              branchId: req.branchId,
              staffId: req.staffId,
              outcome: AVAILABILITY_ERROR_CODE.AVAILABILITY_LOOKUP_FAILED,
            },
          };
        }
        return {
          toolResult: { success: true, ...result },
          resultJson: {
            branchId: req.branchId,
            staffId: req.staffId,
            requestedDate: result.requestedDate ?? null,
            appointmentMinutes: result.appointmentMinutes ?? null,
            slotCount: result.slotCount,
          },
        };
      },
    );
  }

  // ───────────────────────────── Resolution ──────────────────────────────── //

  /**
   * Tenant, branch, doctor and the APPOINTMENT LENGTH for this question.
   *
   * Tenant isolation: a guest's tenant is re-derived from the session's branch
   * on every call (`requireContext`); an authenticated turn's tenant is
   * `ctx.tenantId`, and every id it names is resolved inside that tenant by the
   * engine (`SchedulingRefService` 404s a foreign branch or doctor).
   *
   * The appointment length is the duration of the services being booked —
   * `PublicDiscoveryService.serviceSelection`, the same number
   * `AppointmentsService.create` will write — never a number the model picked.
   */
  async resolveRequest(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<AvailabilityRequest | { error: ToolResult }> {
    let tenantId: string;
    let branchId: string;
    let staffId: string;
    let serviceIds: string[];

    if (this.isGuest(ctx)) {
      try {
        const booking = await this.requirePublicContext(ctx, 'doctor');
        tenantId = booking.tenantId;
        branchId = booking.branchId;
        staffId = booking.staffId!;
        serviceIds = booking.serviceIds ?? [];
      } catch (err) {
        return { error: { success: false, error: this.msg(err) } };
      }
    } else {
      const b = this.uuid(args.branchId);
      const s = this.uuid(args.staffId);
      if (!b || !s) {
        return {
          error: this.badId(
            'branchId and staffId',
            'list_clinic_branches / list_clinic_doctors',
          ),
        };
      }
      tenantId = ctx.tenantId;
      branchId = b;
      staffId = s;
      serviceIds = Array.isArray(args.serviceIds)
        ? args.serviceIds.filter((id): id is string => typeof id === 'string')
        : [];
    }

    if (serviceIds.length > 0) {
      const sel = await this.discovery.serviceSelection(
        tenantId,
        branchId,
        serviceIds,
        { staffId },
      );
      if (sel.notOfferedAtBranch.length > 0) {
        return {
          error: refusal(
            AVAILABILITY_ERROR_CODE.SERVICE_NOT_OFFERED,
            'One or more of the selected services is not offered at this branch.',
            'Tell the patient this service is not available at this branch; offer the services listed for it, or another branch. Do not say the doctor is unavailable.',
            { serviceIds: sel.notOfferedAtBranch },
          ),
        };
      }
      if (sel.notOfferedByDoctor.length > 0) {
        return {
          error: refusal(
            AVAILABILITY_ERROR_CODE.SERVICE_NOT_OFFERED_BY_DOCTOR,
            'This doctor does not perform one or more of the selected services.',
            "Tell the patient this doctor does not provide that service; offer a doctor who does, or one of this doctor's own services. Do not say the doctor is unavailable.",
            { serviceIds: sel.notOfferedByDoctor },
          ),
        };
      }
      if (sel.minutes > 0) {
        return { tenantId, branchId, staffId, serviceMinutes: sel.minutes };
      }
    }

    // No service length is known. A patient-facing channel cannot offer a time
    // without it: the slot list would be whole open windows, and the model
    // would pick an arbitrary start inside one that the booking — sized by
    // the service — then refuses.
    if (this.isGuest(ctx) || ctx.channel === AI_CHANNEL.WHATSAPP) {
      return {
        error:
          serviceIds.length > 0
            ? refusal(
                AVAILABILITY_ERROR_CODE.SERVICE_DURATION_UNKNOWN,
                'The clinic has not set a duration for the selected service, so bookable times cannot be calculated.',
                'Say exactly that and offer to connect the patient with the clinic team. Do not invent times and do not say the doctor is unavailable.',
              )
            : refusal(
                AVAILABILITY_ERROR_CODE.SERVICE_REQUIRED,
                'Bookable times depend on the service being booked.',
                'Ask which service the patient wants (list_clinic_services), then call this tool again with its id in serviceIds. Do not say the doctor is unavailable.',
              ),
      };
    }

    // Staff Dashboard Assistant only: the legacy explicit slot size, else the
    // free windows themselves (rendered WITH their end, see `payload`).
    const slotMinutes =
      typeof args.slotMinutes === 'number' &&
      Number.isFinite(args.slotMinutes) &&
      args.slotMinutes > 0
        ? Math.trunc(args.slotMinutes)
        : undefined;
    return { tenantId, branchId, staffId, serviceMinutes: slotMinutes };
  }

  // ─────────────────────────────── Search ────────────────────────────────── //

  /**
   * The shared "answer an availability question" routine.
   *
   * COST. The first pass asks only for the requested day (or the requested
   * window). A second pass runs ONLY if that came back empty for a reason that
   * can change from day to day, covers only days the first pass did not, and
   * stops as soon as `MAX_ALTERNATIVE_DAYS` days with slots are found — so the
   * normal "yes, Tuesday works" path costs exactly one day's queries.
   *
   * Every date searched lies inside the booking horizon (today … today+13 in
   * the branch's zone): a slot beyond it would be refused at booking, so it is
   * never offered.
   */
  async search(
    req: AvailabilityRequest,
    requestedDate: string | undefined,
    daysAhead: unknown,
  ): Promise<AvailabilityAnswer> {
    const span = Math.min(
      Math.max(
        typeof daysAhead === 'number' && Number.isFinite(daysAhead)
          ? Math.trunc(daysAhead)
          : DEFAULT_AVAILABILITY_DAYS,
        1,
      ),
      PUBLIC_AVAILABILITY_HORIZON_DAYS,
    );

    // The branch's own timezone decides what "today" is — not the server's and
    // not the visitor's. The engine reads every `date` as the BRANCH's local
    // calendar date.
    const zone = await this.branchZone(req.tenantId, req.branchId);
    const today = zonedYmd(new Date(), zone);
    const lastBookable = addDays(today, PUBLIC_AVAILABILITY_HORIZON_DAYS - 1);
    const meta = { requestedDate, slotMinutes: req.serviceMinutes };

    const searchDays = (
      from: string,
      to: string,
      maxDaysWithSlots: number | undefined,
    ) => {
      const end = to > lastBookable ? lastBookable : to;
      if (from > end) return Promise.resolve({ timezone: zone, days: [] });
      return this.availability.rangeWindows(req.tenantId, {
        branchId: req.branchId,
        staffId: req.staffId,
        fromDate: from,
        toDate: end,
        slotMinutes: req.serviceMinutes,
        maxDaysWithSlots,
        notBefore: new Date(),
      });
    };

    // A date that cannot be booked is NOT silently swapped for another one.
    // A past date used to be replaced by "today" while `requestedDate` still
    // echoed the past date, so today's times were presented as that day's.
    if (
      requestedDate &&
      (requestedDate < today || requestedDate > lastBookable)
    ) {
      const reason =
        requestedDate < today
          ? AVAILABILITY_TOOL_REASON.DATE_IN_PAST
          : AVAILABILITY_TOOL_REASON.BEYOND_BOOKING_HORIZON;
      const alt = await searchDays(
        today,
        addDays(today, span - 1),
        MAX_ALTERNATIVE_DAYS,
      );
      return this.payload(alt.timezone, [], available(alt.days), {
        ...meta,
        requestedDayReason: reason,
      });
    }

    // Pass 1 — exactly the day asked about, or the window from today.
    const from = requestedDate ?? today;
    const firstTo = requestedDate ? from : addDays(from, span - 1);
    const first = await searchDays(
      from,
      firstTo,
      requestedDate ? undefined : MAX_ALTERNATIVE_DAYS,
    );
    const withSlots = available(first.days);
    if (withSlots.length > 0) {
      return this.payload(first.timezone, withSlots, [], meta);
    }

    const requestedDayReason = dominantReason(first.days);
    if (PERMANENT_REASONS.has(requestedDayReason)) {
      return this.payload(first.timezone, [], [], {
        ...meta,
        requestedDayReason,
      });
    }

    // Pass 2 — nothing yet. Keep looking, from the day after pass 1 ended,
    // instead of reporting a dead end.
    const altFrom = addDays(firstTo, 1);
    const alt = await searchDays(
      altFrom,
      addDays(altFrom, span - 1),
      MAX_ALTERNATIVE_DAYS,
    );
    return this.payload(alt.timezone, [], available(alt.days), {
      ...meta,
      requestedDayReason,
    });
  }

  /** Model-facing shape: local times, an explicit reason, and explicit guidance. */
  private payload(
    timezone: string,
    days: DayWindows[],
    nextAvailable: DayWindows[],
    meta: {
      requestedDate?: string;
      requestedDayReason?: string;
      slotMinutes?: number;
    },
  ): AvailabilityAnswer {
    const windowsOnly = !meta.slotMinutes;
    const render = (list: DayWindows[]): AvailabilityDay[] =>
      list.map((d) => ({
        date: d.date,
        // Times are rendered in the BRANCH's zone as well as ISO: the model
        // was previously handed only UTC instants and had to convert them
        // itself to tell a patient "2 PM" — a step it got wrong.
        slots: d.windows.map((w) => ({
          startAt: w.startTime,
          localTime: this.localHhmm(w.startTime, timezone),
          ...(windowsOnly
            ? {
                endAt: w.endTime,
                localEndTime: this.localHhmm(w.endTime, timezone),
              }
            : {}),
        })),
      }));

    const slotCount =
      days.reduce((s, d) => s + d.windows.length, 0) +
      nextAvailable.reduce((s, d) => s + d.windows.length, 0);

    let guidance: string;
    if (slotCount === 0) {
      guidance =
        'Nothing is bookable in the searched window. Say so plainly, give the reason (requestedDayExplanation), and offer to connect the visitor with the clinic team — do not repeat the same refusal if they ask again, and never invent a time.';
    } else if (meta.requestedDayReason) {
      guidance =
        'The requested day has nothing — say why (requestedDayExplanation), then offer the times in `nextAvailable` with their dates. Do NOT stop at "unavailable".';
    } else if (windowsOnly) {
      guidance =
        'These are FREE WINDOWS (start and end), not appointment slots: no service was given, so the appointment length is unknown. Pass serviceIds to get bookable start times.';
    } else {
      guidance =
        'Offer these times using `localTime`, grouped by date. Never invent a time that is not listed.';
    }

    return {
      timezone,
      ...(meta.requestedDate ? { requestedDate: meta.requestedDate } : {}),
      ...(meta.slotMinutes ? { appointmentMinutes: meta.slotMinutes } : {}),
      days: render(days),
      nextAvailable: render(nextAvailable),
      slotCount,
      ...(meta.requestedDayReason
        ? {
            requestedDayReason: meta.requestedDayReason,
            requestedDayExplanation:
              AVAILABILITY_REASON_TEXT[meta.requestedDayReason] ??
              AVAILABILITY_REASON_TEXT[
                AVAILABILITY_TOOL_REASON.NO_AVAILABILITY
              ],
          }
        : {}),
      guidance,
    };
  }

  /**
   * The branch's IANA zone — what "today" and every local time mean here.
   * Tenant-scoped: an id from another clinic resolves to nothing (and the
   * engine's own tenant-scoped lookup then refuses it).
   */
  private async branchZone(
    tenantId: string,
    branchId: string,
  ): Promise<string> {
    const rows = await this.dataSource.query(
      `SELECT timezone FROM branches WHERE id = $1::uuid AND "tenantId" = $2::uuid LIMIT 1`,
      [branchId, tenantId],
    );
    return safeZone(rows[0]?.timezone as string | undefined);
  }
}

// ──────────────────────────────── Helpers ────────────────────────────────── //

/** `days` calendar days after a YYYY-MM-DD, as YYYY-MM-DD. */
function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function available(days: DayWindows[]): DayWindows[] {
  return days.filter((d) => d.available);
}

/**
 * The reason that describes an empty search. "Today's hours are over" is only
 * the most informative answer when it is the only one, so a later day's reason
 * (a holiday, a day off, a full book) wins over it.
 */
function dominantReason(days: DayWindows[]): string {
  const informative = days.find(
    (d) => d.reason && d.reason !== DAY_REASON.DAY_ALREADY_PAST,
  );
  return (
    informative?.reason ??
    days[0]?.reason ??
    AVAILABILITY_TOOL_REASON.NO_AVAILABILITY
  );
}

function refusal(
  errorCode: string,
  error: string,
  guidance: string,
  extra: Record<string, unknown> = {},
): ToolResult {
  return { success: false, errorCode, error, guidance, ...extra };
}

/** The ONLY thing the model may say after a failed lookup. */
function lookupFailed(): ToolResult {
  return refusal(
    AVAILABILITY_ERROR_CODE.AVAILABILITY_LOOKUP_FAILED,
    'Availability could not be checked right now because of a system problem.',
    'This says NOTHING about whether the doctor is free: never tell the patient the doctor is unavailable or fully booked. Apologise, try once more, or offer to connect them with the clinic team.',
  );
}
