import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { SubscriptionService } from './subscription.service';
import { TrialFeedbackService } from './trial-feedback.service';
import { SubmitTrialFeedbackDto } from './dto/trial-feedback.dto';
import { TRIAL_FEEDBACK_THROTTLE } from './trial-feedback.throttle';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { ChangePlanDto } from './dto/change-plan.dto';
import { ActivationQuoteQueryDto } from './dto/activation-quote.query.dto';
import { PlanFitQueryDto } from './dto/plan-fit.query.dto';
import { CancelSubscriptionDto } from './dto/cancel-subscription.dto';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';

const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

const S_PLAN = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string', example: 'Professional' },
    price: { type: 'string', example: '299.00' },
    billing_cycle: {
      type: 'string',
      enum: ['MONTHLY', 'YEARLY', 'CUSTOM'],
      example: 'MONTHLY',
    },
    custom_cycle_value: { type: 'number', nullable: true, example: null },
    custom_cycle_unit: {
      type: 'string',
      enum: ['DAY', 'MONTH', 'YEAR'],
      nullable: true,
      example: null,
    },
    max_branches: { type: 'number', nullable: true, example: 5 },
    max_users: { type: 'number', nullable: true, example: 25 },
    max_ai_tokens: { type: 'string', nullable: true, example: '1000000' },
    max_whatsapp_messages: { type: 'number', nullable: true, example: 5000 },
    max_appointments: { type: 'number', nullable: true, example: 10000 },
    max_campaigns: { type: 'number', nullable: true, example: 50 },
    is_active: { type: 'boolean', example: true },
    is_custom: { type: 'boolean', example: false },
    is_public_free_tier: { type: 'boolean', example: false },
    insurance_enabled: {
      type: 'boolean',
      example: false,
      description:
        'Whether the plan includes Insurance (the NPHIES module), with unlimited use.',
    },
  },
};

const S_SUBSCRIPTION = {
  type: 'object',
  properties: {
    subscription: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: {
          type: 'string',
          enum: [
            'TRIAL',
            'ACTIVE',
            'PAST_DUE',
            'CANCELLED',
            'SUSPENDED',
            'GRACE_EXPIRED',
            'PENDING_PAYMENT',
          ],
          example: 'ACTIVE',
        },
        starts_at: { type: 'string', format: 'date-time' },
        ends_at: { type: 'string', format: 'date-time' },
        grace_started_at: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          description:
            'FND-031: when PAST_DUE ("expired-in-grace") was entered.',
        },
        grace_expired_at: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          description: 'FND-031: when GRACE_EXPIRED was entered.',
        },
        auto_renew: { type: 'boolean', example: true },
        plan: S_PLAN,
      },
    },
    effectiveStatus: {
      type: 'string',
      enum: [
        'TRIAL',
        'ACTIVE',
        'PAST_DUE',
        'CANCELLED',
        'SUSPENDED',
        'GRACE_EXPIRED',
        'PENDING_PAYMENT',
      ],
      example: 'ACTIVE',
      description:
        'Live-derived status: ACTIVE/TRIAL past ends_at reads as PAST_DUE; PAST_DUE whose grace window has elapsed reads as GRACE_EXPIRED — never a race against the background transition sweep.',
    },
    isUsable: {
      type: 'boolean',
      example: true,
      description:
        'Whether this subscription alone grants platform access — false for GRACE_EXPIRED (a full lock since owner decision D2), CANCELLED, SUSPENDED and PENDING_PAYMENT.',
    },
    accessState: {
      type: 'string',
      enum: [
        'active',
        'expired-in-grace',
        'grace-expired',
        'terminal',
        'pending-payment',
      ],
      example: 'active',
      description:
        'FND-031 — the three (plus terminal) access states named in the finding. Additive; never derive this from `status` client-side (LG-10).',
    },
    graceEndsAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description:
        'FND-031 — set only while accessState is "expired-in-grace"; when new billable/usage-increasing actions will start being refused.',
    },
    pendingPlan: {
      ...S_PLAN,
      nullable: true,
      description:
        'A downgrade scheduled for the next renewal: the plan the subscription will switch to when the current period ends. Null when nothing is scheduled.',
    },
    openInvoice: {
      type: 'object',
      nullable: true,
      description:
        'The one OPEN invoice there is to pay (first payment, upgrade, renewal). Pay it through POST /billing/invoices/{id}/checkout.',
      properties: {
        id: { type: 'string', format: 'uuid' },
        kind: {
          type: 'string',
          enum: ['INITIAL', 'UPGRADE', 'RENEWAL', 'REACTIVATION'],
          nullable: true,
        },
        amount: { type: 'string', example: '299.00' },
        currency: { type: 'string', example: 'SAR' },
      },
    },
  },
};

/**
 * Subscription lifecycle + plan catalogue.
 *
 * Guarded by PermissionsGuard (RBAC). ActiveTenantGuard is intentionally NOT
 * applied: these are account-level operations that must remain reachable so a
 * tenant can fix/restore its own billing. Tenant id comes from TenantContext.
 */
@ApiTags('Subscriptions')
@ApiBearerAuth('JWT-auth')
@Controller('subscriptions')
@UseGuards(PermissionsGuard)
export class SubscriptionController {
  constructor(
    private readonly subscriptions: SubscriptionService,
    private readonly trialFeedback: TrialFeedbackService,
    private readonly ctx: TenantContextService,
  ) {}

  // ───────────────────────────── Plans ───────────────────────────────────── //

  @ApiOperation({
    summary: 'List available subscription plans',
    description: `
**Protected — requires \`subscription.read\`.**

Returns the active, global plan catalogue (price, billing cycle, limits and
feature caps) so the client can render a comparison/pricing table.

**Who can call this:** Owner, Manager (\`subscription.read\`). Plans are global
(not tenant-scoped) but only authenticated tenant users can browse them here.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Active plans.',
    schema: { type: 'array', items: S_PLAN },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @Get('plans')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  listPlans() {
    return this.subscriptions.listPlans();
  }

  @ApiOperation({
    summary: 'Get plan details (features & limits)',
    description: `
**Protected — requires \`subscription.read\`.**

Returns one plan with its full limit/feature set. Use for a plan detail or
comparison view.

**Who can call this:** Owner, Manager (\`subscription.read\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Plan UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Plan details.', schema: S_PLAN })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Plan not found.', schema: S_ERROR })
  @Get('plans/:id')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getPlan(@Param('id', ParseUUIDPipe) id: string) {
    // GAP-24: a negotiated (custom) plan is only visible to the clinic it was assigned to.
    return this.subscriptions.getPlanForTenant(this.ctx.requireTenantId(), id);
  }

  // ─────────────────────────── Subscription ──────────────────────────────── //

  @ApiOperation({
    summary: "Create a subscription for the caller's tenant",
    description: `
**Protected — requires \`subscription.manage\`.**

Subscribes the caller's tenant to a plan, computing \`starts_at\`/\`ends_at\`
from the plan's billing cycle. For non-trial subscriptions, the first
invoice is issued automatically (OPEN).

**Activation only after payment.** When online payment is available, a paid
plan starts as \`PENDING_PAYMENT\` (not usable) and the response carries the
\`openInvoice\` to pay through \`POST /billing/invoices/{id}/checkout\`. It
becomes \`ACTIVE\`, with its period counted from the payment, only when that
invoice is paid. A trial, a free plan, or an environment with no online
payment activates immediately, as before.

**Business rules**
- The plan must exist and be active (422 otherwise).
- One active subscription per tenant — a second attempt returns 409.

**Who can call this:** Owner (\`subscription.manage\`).

**Tenant scoping:** Always created for the caller's own tenant.
    `.trim(),
  })
  @ApiCreatedResponse({
    description: 'Subscription created.',
    schema: S_SUBSCRIPTION,
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Plan not found.', schema: S_ERROR })
  @ApiConflictResponse({
    description: 'Tenant already has an active subscription.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Plan is inactive.',
    schema: S_ERROR,
  })
  @Post()
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  create(@Body() dto: CreateSubscriptionDto) {
    return this.subscriptions.create(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Can this clinic start a free trial?',
    description: `
**Protected — requires \`subscription.read\`.**

The server's answer for the billing page's "Start free trial" action, so the
client never re-derives the rules. \`reason\` is one of \`FREE_MODE\` (the
platform is in free mode), \`TRIAL_ACTIVE\` (the clinic's automatic trial,
started at its first approval, is still running — \`trialEndsAt\` says until
when), \`ALREADY_SUBSCRIBED\`, \`TRIAL_USED\` (one trial per clinic, ever) or
\`AWAITING_APPROVAL\` (never approved yet: the automatic trial starts then).
\`durationDays\` is the length a new trial would have.

**Tenant scoping:** Always the caller's own tenant.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Eligibility.',
    schema: {
      type: 'object',
      properties: {
        eligible: { type: 'boolean' },
        durationDays: { type: 'number', example: 14 },
        reason: {
          type: 'string',
          nullable: true,
          enum: [
            'FREE_MODE',
            'ALREADY_SUBSCRIBED',
            'TRIAL_ACTIVE',
            'TRIAL_USED',
            'AWAITING_APPROVAL',
          ],
        },
        trialEndsAt: { type: 'string', format: 'date-time', nullable: true },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @Get('trial-eligibility')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getTrialEligibility() {
    return this.subscriptions.getTrialEligibility(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'What it costs to subscribe to a plan, itemised',
    description: `
**Protected — requires \`subscription.read\`.**

The activation quote (subscription audit SUB-04): the plan price plus what the
clinic's free trial used ABOVE that plan's MONTHLY allowances, priced at the
catalog unit price, line by line, in minor units. Excess capacity (branches,
seats, storage…) is never charged: see \`GET /subscriptions/plan-fit\`.
Computed on the server from the clinic's own
records — nothing comes from the client — and re-computed by the server when the
invoice is issued, so the total shown here is the amount charged. The trial's own
usage is never reset or deleted.

\`overageSkipped\` says why a clinic pays the plan price alone: \`NO_TRIAL\`
(it never had a trial window), \`FREE_PLAN\`, or \`ALREADY_PAID\` (its trial was
settled with an earlier payment). \`notCharged\` lists items over the limit that
have no active price in the platform's currency: they are shown, not billed.
`,
  })
  @ApiOkResponse({
    description: 'The itemised quote.',
    schema: {
      type: 'object',
      properties: {
        plan: { type: 'object' },
        currency: { type: 'string' },
        trial: { type: 'object', nullable: true },
        overageSkipped: { type: 'string', nullable: true },
        lines: { type: 'array', items: { type: 'object' } },
        notCharged: { type: 'array', items: { type: 'object' } },
        overageMinor: { type: 'integer' },
        totalMinor: { type: 'integer' },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @Get('activation-quote')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getActivationQuote(@Query() query: ActivationQuoteQueryDto) {
    return this.subscriptions.getActivationQuote(
      this.ctx.requireTenantId(),
      query.planId,
    );
  }

  @ApiOperation({
    summary: 'What does upgrading to a plan cost right now?',
    description: `
**Protected — requires \`subscription.read\`.**

Read-only preview of a plan change. For an upgrade of a paid, ACTIVE plan in the
middle of its period, \`mode\` is \`prorated\`: the clinic pays only the price
difference for the time left, the plan switches when the payment is confirmed, and
the renewal date (\`renewsAt\`) is kept — the next renewal bills the new plan's
full price. \`full\` = the new plan's full price for a fresh period (trial,
lapsed, free plan, different billing cycle). \`none\` = not an upgrade.

The amount is the one \`POST /subscriptions/change-plan\` invoices (the same
computation, to the cent, at the moment the invoice is issued).

**Tenant scoping:** Always the caller's own subscription.`,
  })
  @ApiOkResponse({ description: 'The quote.' })
  @Get('upgrade-quote')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getUpgradeQuote(@Query() query: ActivationQuoteQueryDto) {
    return this.subscriptions.getUpgradeQuote(
      this.ctx.requireTenantId(),
      query.planId,
    );
  }

  @ApiOperation({
    summary: "Does the clinic's current usage fit a plan?",
    description: `
**Protected — requires \`subscription.read\`.**

Compares what the clinic holds now (branches, staff, patients, storage,
knowledge-base entries, training files) with the plan's EFFECTIVE limits: the
plan, raised by any limit override and by purchased capacity. Without
\`planId\`, the clinic's current plan.

\`fits=false\` means the plan cannot be activated or paid for yet: subscribe,
checkout and card payment answer 422 \`PLAN_USAGE_EXCEEDED\`. Each exceeded
resource lists how it can be resolved, and \`upgradeCandidates\` holds the
public plans that fit everything. Monthly allowances never block.

**Tenant scoping:** Always the caller's own tenant; a negotiated plan of another
clinic answers 404.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'The plan-fit report.',
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'string', format: 'uuid' },
        planName: { type: 'string' },
        fits: { type: 'boolean' },
        evaluatedAt: { type: 'string', format: 'date-time' },
        resources: { type: 'array', items: { type: 'object' } },
        exceeded: { type: 'array', items: { type: 'string' } },
        upgradeCandidates: { type: 'array', items: { type: 'object' } },
        heldPayment: {
          type: 'object',
          nullable: true,
          properties: {
            invoiceId: { type: 'string', format: 'uuid' },
            planId: { type: 'string', format: 'uuid' },
            paidAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Plan not found, or no subscription to evaluate.',
    schema: S_ERROR,
  })
  @Get('plan-fit')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getPlanFit(@Query() query: PlanFitQueryDto) {
    return this.subscriptions.getPlanFit(
      this.ctx.requireTenantId(),
      query.planId,
    );
  }

  @ApiOperation({
    summary: "Get the clinic's free-trial feedback state",
    description: `
**Protected — requires \`subscription.manage\`.**

Returns the live trial (end date and server-computed days left), the clinic's
stored answer if there is one, and whether a new answer can be submitted. The
trial is always the caller's own; no id is accepted.

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({ description: 'Feedback state.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @Get('trial-feedback')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  getTrialFeedback() {
    return this.trialFeedback.get(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Submit (or update) free-trial feedback',
    description: `
**Protected — requires \`subscription.manage\`.**

Stores a 1–5 rating and an optional comment (max 1000 characters) for the
caller's own live trial. One answer per trial: submitting again updates it.
The tenant and subscription come from the session — the body cannot name them.
An optional \`messageId\` is kept only when it belongs to the caller's own
trial; anything else is ignored.

Throttled to 10 requests a minute.

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({ description: 'Feedback stored; the new feedback state.' })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'The clinic has no active free trial.',
    schema: S_ERROR,
  })
  @Put('trial-feedback')
  @Throttle(TRIAL_FEEDBACK_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  submitTrialFeedback(
    @Body() dto: SubmitTrialFeedbackDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.trialFeedback.submit(this.ctx.requireTenantId(), userId, dto);
  }

  @ApiOperation({
    summary: 'Get the current subscription status',
    description: `
**Protected — requires \`subscription.read\`.**

Returns the tenant's current subscription with its plan, plus a computed
\`effectiveStatus\` (adds the derived \`EXPIRED\` state when \`ends_at\` has
passed) and an \`isUsable\` flag the frontend can use to gate UI.

**Who can call this:** Owner, Manager (\`subscription.read\`).

**Tenant scoping:** Always the caller's own subscription.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Current subscription.',
    schema: S_SUBSCRIPTION,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.read`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'No subscription found for this tenant.',
    schema: S_ERROR,
  })
  @Get('current')
  @RequirePermissions(PERMISSION.SUBSCRIPTION_READ)
  getCurrent() {
    return this.subscriptions.getCurrent(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: "The clinic's platform-access state (drives the lock screen)",
    description: `
**Protected — any authenticated clinic user.** Deliberately NOT behind
\`subscription.read\`: a receptionist of a locked clinic must be able to learn
that the clinic is locked, not just see a wall of errors.

Returns ONE named \`state\` — \`not_approved\`, \`free_mode\`, \`free_access\`,
\`trial\`, \`active\`, \`grace\`, \`trial_ended\`, \`lapsed\`, \`no_subscription\` —
plus \`hasAccess\`, the access \`source\`, \`expiresAt\`, \`trialEndsAt\` and, only in
\`grace\`, \`graceEndsAt\`. It is derived from the same decision every guard
enforces, so the client never re-derives it. Reachable in EVERY state, including
the locked ones.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'The clinic access state.',
    schema: {
      type: 'object',
      properties: {
        state: {
          type: 'string',
          enum: [
            'not_approved',
            'free_mode',
            'free_access',
            'trial',
            'active',
            'grace',
            'trial_ended',
            'lapsed',
            'no_subscription',
          ],
        },
        hasAccess: { type: 'boolean' },
        source: { type: 'string' },
        expiresAt: { type: 'string', format: 'date-time', nullable: true },
        trialEndsAt: { type: 'string', format: 'date-time', nullable: true },
        graceEndsAt: { type: 'string', format: 'date-time', nullable: true },
        reconciliation: {
          type: 'object',
          nullable: true,
          description:
            'Set while a locked clinic is over the plan it chose: only the resources in `exceeded` can be read and removed.',
          properties: {
            pendingPlanId: { type: 'string', format: 'uuid' },
            exceeded: { type: 'array', items: { type: 'string' } },
            allowedPaths: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @Get('access-state')
  getAccessState() {
    return this.subscriptions.getAccessState(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Upgrade or downgrade the plan',
    description: `
**Protected — requires \`subscription.manage\`.**

Moves the current subscription to a different active plan. Direction is
implied by price. The response carries \`mode\`:

- \`checkout\` — an **upgrade** (or trial → paid). An invoice was issued
  (\`invoiceId\`); the plan switches ONLY when it is paid. Nothing changes
  before that. In the middle of a paid, ACTIVE period (same billing cycle) the
  invoice is PRORATED: only the price difference for the time left, and the
  period is kept — the renewal date does not move, so the next renewal bills the
  new plan's full price. Otherwise (trial, lapsed, free plan, different cycle)
  it is the full new price for a fresh period from the payment. \`GET
  /subscriptions/upgrade-quote\` previews the amount.
- \`scheduled\` — a **downgrade**. No charge now; it takes effect at the next
  renewal (\`effectiveAt\`), which is billed at the lower price. Re-selecting
  the current plan withdraws it (\`mode: 'cleared'\`).
- \`switched\` — applied at once: no online payment is available, or the
  target plan is free.

**Business rules:** target plan must exist, be active, and differ from the
current plan (409 if same). 409 as well while another invoice is open or being
paid — settle or cancel it first.

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({
    description:
      'Plan change accepted — see mode for what happened (checkout / scheduled / switched / cleared).',
    schema: {
      type: 'object',
      properties: {
        ...S_SUBSCRIPTION.properties,
        mode: {
          type: 'string',
          enum: ['switched', 'checkout', 'scheduled', 'cleared'],
        },
        invoiceId: {
          type: 'string',
          format: 'uuid',
          description: 'Present when mode is "checkout".',
        },
        effectiveAt: {
          type: 'string',
          format: 'date-time',
          description: 'Present when mode is "scheduled".',
        },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'No active subscription, or target plan not found.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Already on the requested plan.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Target plan is inactive.',
    schema: S_ERROR,
  })
  @Post('change-plan')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  changePlan(@Body() dto: ChangePlanDto) {
    return this.subscriptions.changePlan(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Cancel the subscription',
    description: `
**Protected — requires \`subscription.manage\`.**

Cancels the subscription. With \`cancelAtPeriodEnd=true\`, access is kept
until \`ends_at\` and only auto-renew is switched off; otherwise it is
cancelled immediately (status → CANCELLED).

Schema note: \`reason\` is accepted for audit logging only (no column to
persist it).

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Subscription cancelled.',
    schema: S_SUBSCRIPTION,
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'No active subscription found.',
    schema: S_ERROR,
  })
  @Post('cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  cancel(@Body() dto: CancelSubscriptionDto) {
    return this.subscriptions.cancel(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Reactivate a cancelled / past-due subscription',
    description: `
**Protected — requires \`subscription.manage\`.**

Re-enables auto-renew and brings a cancelled or past-due subscription back.
A period that is still paid for resumes at once. A LAPSED one must be paid for
again when online payment is available: a reactivation invoice is issued
(\`openInvoice\` in the response) and a cancelled subscription waits as
\`PENDING_PAYMENT\` until it is paid; a past-due one pays its outstanding
renewal invoice. With no online payment available it returns to ACTIVE with a
fresh period, as before.

An ACTIVE subscription with auto-renew turned off (cancelled at period end)
simply resumes auto-renew: nothing is charged and no invoice is issued — the
current period is already paid, and the renewal bills the next one when due.

**Business rules:** 409 if already active AND auto-renewing, suspended, or still on a trial.

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Subscription reactivated.',
    schema: S_SUBSCRIPTION,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'No subscription found for this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description:
      'Subscription is already active and auto-renewing, suspended, or a trial.',
    schema: S_ERROR,
  })
  @Post('reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  reactivate() {
    return this.subscriptions.reactivate(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Activate the plan a held payment was made for',
    description: `
**Protected — requires \`subscription.manage\`.**

A payment that lands while the clinic's usage no longer fits its plan is booked
but HELD (\`heldPayment\` in \`GET /subscriptions/plan-fit\`). Once usage fits —
after removing records or buying capacity — this activates the plan, with the
period counted from now. **Nothing is charged.** While a payment is held,
changing plan, cancelling and reactivating answer 409 \`PLAN_PAYMENT_HELD\`.

No body: the clinic and the payment come from the session.

**Who can call this:** Owner (\`subscription.manage\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Plan activated.',
    schema: S_SUBSCRIPTION,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `subscription.manage`.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'No payment is waiting to be applied.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'The payment is being refunded, or the subscription changed.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Usage still does not fit the plan (`PLAN_USAGE_EXCEEDED`).',
    schema: S_ERROR,
  })
  @Post('apply-paid')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SUBSCRIPTION_MANAGE)
  applyPaid() {
    return this.subscriptions.applyPaid(this.ctx.requireTenantId());
  }
}
