import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AppointmentsService } from '../../appointment/appointment.service';
import { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import { AvailabilityService } from '../../scheduling/availability.service';
import { CustomerService } from '../../crm/customer.service';
import { StaffService } from '../../staff/staff.service';
import { TenantService } from '../../tenant/tenant.service';
import { BranchService } from '../../tenant/branch.service';
import { PaymentLinkService } from '../../payments/payment-link.service';
import { HandoverRequestService } from '../handover-request.service';
import { AiToolCallLedger } from './ai-tool-call-ledger';
import type { AiBookingPaymentLink } from './ai-tool-payment-link';
import { AiToolConfirmationGate } from './ai-tool-confirmation-gate';
import { PublicBookingContextService } from '../../public-booking/public-booking-context.service';
import { ConversationSessionService } from '../../ai-orchestrator/conversation-session.service';
import { WhatsappBotActorService } from '../../whatsapp/whatsapp-bot-actor.service';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import {
  toolBadId,
  toolErrorMessage,
  toolIsGuest,
  toolLocalHhmm,
  toolOneLine,
  toolStr,
  toolUuid,
  type ToolResult,
} from './ai-tool-args';
import type { ToolContext } from './ai-tool-dispatch.service';

/**
 * How the dispatcher runs one tool (audit P-04). Each handler lists the tools
 * it owns in `routes()`, keyed by tool name; the dispatcher merges the lists
 * and looks the name up, so adding a tool is its definition plus its handler.
 */
export interface AiToolRoute {
  /**
   * A session-state step (`select_*`, `booking_*`): the dispatcher records one
   * attempt row per call and never claims an idempotency key (AI-008/C1).
   */
  sessionState?: boolean;
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

export type AiToolRoutes = Readonly<Record<string, AiToolRoute>>;

/** How the model reads `onlyAtBranches` on a clinic-wide service list. */
export const BRANCH_LIMITED_GUIDANCE =
  'A service with onlyAtBranches is offered ONLY at the branches named there (an empty list: at no open branch). Never offer or suggest it for another branch, and name its branches when you mention it. A service without onlyAtBranches is offered at every branch.';


export interface AiToolHandlerDeps {
  appointments: AppointmentsService;
  availability: AvailabilityService;
  discovery: PublicDiscoveryService;
  customers: CustomerService;
  staff: StaffService;
  dataSource: DataSource;
  handovers: HandoverRequestService;
  tenants: TenantService;
  paymentLinks: PaymentLinkService;
  bookingContext: PublicBookingContextService;
  botActor: WhatsappBotActorService;
  tenantContext: TenantContextService;
  sessions: ConversationSessionService;
  branches: BranchService;
  ledger: AiToolCallLedger;
  gate: AiToolConfirmationGate;
  logger: Logger;
  /** The auto payment link after a booking (public and WhatsApp booking). */
  paymentLink: AiBookingPaymentLink;
}

/** What every tool handler needs: the call ledger, the confirmation gate, a logger. */
export type AiToolHandlerCore = Pick<
  AiToolHandlerDeps,
  'ledger' | 'gate' | 'logger'
>;

/**
 * The booking context for a public turn, a missing step turned into
 * model-readable guidance. Shared by the public booking and availability tools.
 */
export function requirePublicContext(
  bookingContext: PublicBookingContextService,
  ctx: ToolContext,
  need: 'branch' | 'doctor' | 'book',
) {
  return bookingContext.requireContext(
    ctx.tenantId,
    ctx.aiConversationId,
    ctx.principal,
    need,
  );
}

/**
 * What the tool handlers share: the helpers every handler uses (argument
 * parsing, the idempotent `run`, attempt recording, the confirmation gate).
 *
 * Audit P-05: a handler receives only what it uses. The base holds the core
 * (ledger, gate, logger); each handler declares its own domain dependencies
 * as a `Pick` of `AiToolHandlerDeps` and keeps them itself. Handlers are plain
 * classes built by `AiToolDispatchService`, so its constructor and every
 * place that builds it are unchanged.
 */
export abstract class AiToolHandlerBase {
  protected readonly logger: Logger;
  private readonly ledger: AiToolCallLedger;
  private readonly gate: AiToolConfirmationGate;

  constructor(core: AiToolHandlerCore) {
    this.logger = core.logger;
    this.ledger = core.ledger;
    this.gate = core.gate;
  }

  protected isGuest(ctx: ToolContext): boolean {
    return toolIsGuest(ctx);
  }

  protected str(v: unknown): string | undefined {
    return toolStr(v);
  }

  protected uuid(v: unknown): string | undefined {
    return toolUuid(v);
  }

  protected badId(field: string, source: string): ToolResult {
    return toolBadId(field, source);
  }

  protected msg(err: unknown): string {
    return toolErrorMessage(err, this.logger);
  }

  protected oneLine(text: string | null | undefined): string {
    return toolOneLine(text);
  }

  protected localHhmm(iso: string, zone: string): string {
    return toolLocalHhmm(iso, zone);
  }

  protected recordAttempt(
    ctx: ToolContext,
    toolName: string,
    args: Record<string, unknown>,
    status: 'DENIED' | 'REFUSED',
    reason: string,
  ): Promise<void> {
    return this.ledger.recordAttempt(ctx, toolName, args, status, reason);
  }

  protected findByKey(tenantId: string, key: string) {
    return this.ledger.findByKey(tenantId, key);
  }

  protected run(
    ctx: ToolContext,
    toolName: string,
    key: string,
    args: Record<string, unknown>,
    executor: Parameters<AiToolCallLedger['run']>[4],
    resourceTenantId?: string,
  ): Promise<ToolResult> {
    return this.ledger.run(ctx, toolName, key, args, executor, resourceTenantId);
  }

  protected verifyConfirmation(
    ctx: ToolContext,
    key: string,
  ): Promise<'confirmed' | 'same_turn' | 'none'> {
    return this.gate.verify(ctx, key);
  }

  protected issueConfirmation(
    ctx: ToolContext,
    key: string,
    ttlMs?: number,
  ): Promise<string> {
    return this.gate.issue(ctx, key, ttlMs);
  }

  // ── Shared by more than one handler (moved verbatim) ──────────────────────── //


  /**
   * `price: null` means the clinic has not PUBLISHED a price — it does not mean
   * the service is free, which is exactly how the model reported it to a patient
   * ("it's dental, and it's free"), and on WhatsApp it once filled the gap with a
   * number it had never been given (F-26). Naming the state explicitly costs one
   * field and removes the only reading that could produce either. Shared by the
   * public and the WhatsApp service lists so they can never disagree.
   */
  servicesForModel<
    T extends {
      price: number | null;
      bookable?: boolean;
      onlyAtBranches?: string[];
    },
  >(
    services: T[],
  ): {
    services: (T & { priceStatus: 'NOT_PUBLISHED' | 'PUBLISHED' })[];
    guidance: string;
  } {
    // D4: a listed service may be unbookable; only then is the rule spelled out.
    const unbookable = services.some((s) => s.bookable === false)
      ? ' A service with bookable false is listed for information only and cannot be booked online now — unbookableReason VARIABLE_PRICE: the price is set at the visit; NO_DURATION: not set up for booking; NO_PROVIDER: no doctor offers it at this branch. Say that and offer the clinic team; never try to book it.'
      : '';
    const limited = services.some((s) => s.onlyAtBranches)
      ? ` ${BRANCH_LIMITED_GUIDANCE}`
      : '';
    return {
      services: services.map((s) => ({
        ...s,
        priceStatus: s.price == null ? 'NOT_PUBLISHED' : 'PUBLISHED',
      })),
      guidance:
        'durationMinutes is how long the appointment takes. A service with priceStatus NOT_PUBLISHED has no published price — say the clinic has not listed one; NEVER call it free and NEVER state a number for it. Only price 0 is free.' +
        unbookable +
        limited,
    };
  }


  // ─────────────────────── Public booking (anonymous) ─────────────────────── //
  //
  // Every tool below is safe for a principal with NO permissions and NO clinic
  // tenant, because of three invariants:
  //   1. the clinic tenant is re-derived server-side from the persisted branch
  //      selection (`PublicBookingContextService`), never taken from an argument;
  //   2. each `select_*` VALIDATES against live data before recording, so the
  //      session can never hold a combination the backend would not accept; and
  //   3. the write itself runs as the SELECTED clinic's `ai-bot` actor, so the
  //      visitor is never granted `appointments.create`.

}
