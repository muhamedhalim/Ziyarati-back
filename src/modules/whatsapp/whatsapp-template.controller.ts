import { parseIdempotencyKey } from '../../common/http/idempotency-key';
import {
  Body,
  Headers,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { WhatsappTemplateService } from './whatsapp-template.service';
import { WhatsappExecutionService } from './whatsapp-execution.service';
import { WhatsappTemplateLibraryService } from './template-library/template-library.service';
import { WhatsappTemplateBulkJobService } from './template-library/template-bulk-job.service';
import { AdoptLibraryTemplateDto } from './dto/adopt-library-template.dto';
import { BulkLibraryTemplatesDto } from './dto/bulk-library-templates.dto';
import { ApplyLibraryUpdateDto } from './dto/apply-library-update.dto';
import { ResubmitWhatsappTemplateDto } from './dto/resubmit-whatsapp-template.dto';
import { SubmitWhatsappTemplateDto } from './dto/submit-whatsapp-template.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ValidateWhatsappTemplateDto } from './dto/validate-whatsapp-template.dto';
import { UpdateTemplateVariableMappingDto } from './dto/update-template-variable-mapping.dto';
import { CreateWhatsappTemplateDto } from './dto/create-whatsapp-template.dto';
import { UpdateWhatsappTemplateDto } from './dto/update-whatsapp-template.dto';
import { WhatsappTemplateFilterDto } from './dto/whatsapp-template-filter.dto';
import { SendTemplateMessageDto } from './dto/send-template-message.dto';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import {
  WHATSAPP_TEMPLATE_STATUSES,
  WHATSAPP_TEMPLATE_VARIABLE_SOURCES,
} from './whatsapp.constants';
import { testAwareLimit } from '../../common/throttler/test-aware-limit';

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

const S_TEMPLATE = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string', example: 'appointment_reminder' },
    language: { type: 'string', example: 'ar' },
    category: { type: 'string', nullable: true, example: 'UTILITY' },
    status: {
      type: 'string',
      enum: [
        'draft',
        'pending_review',
        'approved',
        'rejected',
        'paused',
        'disabled',
      ],
      example: 'approved',
    },
    components: { type: 'object', nullable: true, additionalProperties: true },
    provider_template_id: {
      type: 'string',
      nullable: true,
      description: "Meta's own template id.",
      example: '1234567890123456',
    },
    waba_id: { type: 'string', nullable: true, example: '102290129340398' },
    rejected_reason: {
      type: 'string',
      nullable: true,
      description:
        "Meta's reason, when the template was rejected/paused/disabled.",
    },
    variable_mapping: {
      type: 'object',
      nullable: true,
      additionalProperties: { type: 'string' },
      description:
        'Placeholder to trusted data source, used by the notification pipeline.',
    },
    last_synced_at: { type: 'string', format: 'date-time', nullable: true },
    needs_refresh: {
      type: 'boolean',
      description:
        'True when the status is older than the freshness window (or never reconciled): show "needs refresh", not the status as current.',
    },
    created_at: { type: 'string', format: 'date-time' },
  },
};

const S_TEMPLATE_LIST = {
  type: 'object',
  properties: {
    data: { type: 'array', items: S_TEMPLATE },
    total: { type: 'number', example: 14 },
    page: { type: 'number', example: 1 },
    limit: { type: 'number', example: 20 },
  },
};

const S_SEND_RESULT = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'],
      example: 'SENT',
    },
    providerMessageId: {
      type: 'string',
      nullable: true,
      example: 'noop_wamid_...',
    },
    recipient: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        id: { type: 'string', nullable: true },
        to: { type: 'string' },
      },
    },
    logId: { type: 'string', format: 'uuid' },
  },
};

/**
 * WhatsApp templates + template-message sending. Guarded by PermissionsGuard +
 * ActiveTenantGuard; tenant id from TenantContext.
 */
/**
 * Starting / resuming a library run (or a bulk adopt) is a person's click: a
 * few a minute is plenty, and stops a script from looping it. The Meta calls
 * themselves are paced by the run, per WABA.
 */
const LIBRARY_BULK_THROTTLE = {
  default: {
    limit: testAwareLimit(3),
    ttl: 60_000,
  },
};

@ApiTags('WhatsApp Templates')
@ApiBearerAuth('JWT-auth')
@Controller('whatsapp/templates')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.WHATSAPP)
export class WhatsappTemplateController {
  constructor(
    private readonly templates: WhatsappTemplateService,
    private readonly library_: WhatsappTemplateLibraryService,
    private readonly bulkJobs: WhatsappTemplateBulkJobService,
    private readonly execution: WhatsappExecutionService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Create a template on Meta',
    description: `
**Protected — requires \`whatsapp.templates.manage\`. Clinic must be active.**

Submits a **real** message template to Meta
(\`POST /{waba-id}/message_templates\`) on the clinic's own connected WhatsApp
Business Account, then stores the mirror row.

**Order of operations:** Meta is called BEFORE anything is persisted. If Meta
rejects the template nothing is written, so there is never a local row for a
template that does not exist on the WABA.

**Status comes from Meta** (normally \`pending_review\`) and can never be
supplied by the caller — see \`PATCH :id/status\` (GAP-002). The WABA is taken
from the tenant's resolved account, never from the request body.

Unique per (tenant, WABA, name, language) — a duplicate on the same WABA returns 409.

**Who can call this:** Owner, Manager (\`whatsapp.templates.manage\`).
    `.trim(),
  })
  @ApiCreatedResponse({
    description: 'Template created on Meta and mirrored locally.',
    schema: S_TEMPLATE,
  })
  @ApiBadRequestResponse({
    description:
      'Validation failed (name format, language code, category, components).',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `whatsapp.templates.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Template name+language already exists.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'No connected WhatsApp account, referenced account not in this tenant, invalid component structure (missing BODY, placeholders without examples), or Meta rejected the template.',
    schema: S_ERROR,
  })
  @Post()
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  async create(@Body() dto: CreateWhatsappTemplateDto) {
    const tenantId = this.ctx.requireTenantId();
    const created = await this.templates.create(tenantId, dto);
    return this.templates.findOneView(tenantId, created.id);
  }

  @ApiOperation({
    summary: 'Validate a template draft (dry run)',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Runs the same pre-submission checks as create (placeholder numbering, start/end
position, adjacency, sample values, length limits, variable density) and
returns every issue with a stable \`code\`, the \`field\` it belongs to and a
suggested fix. **Nothing is sent to Meta and nothing is stored.**

\`valid: true\` means no structural error was found; it is **not** a promise of
approval. Meta's own review (policy, category, an unpublished variable-density
rule) still decides. Density is reported as a \`warning\`, never an error.
    `.trim(),
  })
  @ApiOkResponse({ description: 'Validation result.' })
  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  validate(@Body() dto: ValidateWhatsappTemplateDto) {
    return this.templates.validate(dto);
  }

  @ApiOperation({
    summary: 'Data sources a placeholder can be bound to',
    description:
      '**Protected, `whatsapp.templates.read`.** The closed set of trusted values (patient name, appointment date, ...) the notification pipeline can fill a placeholder with.',
  })
  @ApiOkResponse({ description: 'Source identifiers.' })
  @Get('variable-sources')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  variableSources() {
    return { sources: WHATSAPP_TEMPLATE_VARIABLE_SOURCES };
  }

  @ApiOperation({
    summary: 'Ready-made template library',
    description: `
**Protected, requires \`whatsapp.templates.read\`.**

The platform's catalog of ready-made Arabic templates, each merged with this
clinic's own copy when it has adopted one (\`adopted\`: the usual template view,
including \`status\`, Meta's real \`category\` and \`readiness\`).

\`proposed_category\` is only what we suggest: **Meta decides** the category on
review, and the adopted copy's \`category\` is Meta's answer. Nothing in the
library is pre-approved, and nothing is ever submitted to Meta by adopting one.
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Library entries with the clinic’s copy attached.',
  })
  @ApiQuery({
    name: 'accountId',
    required: false,
    description:
      'WhatsApp account whose WABA the copies are shown for (re-validated against the tenant). Omitted = the default connected account. Meta approves per WABA, so each WABA has its own copies and statuses.',
  })
  @Get('library')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  library(
    @Query('accountId', new ParseUUIDPipe({ optional: true }))
    accountId?: string,
  ) {
    return this.library_.list(this.ctx.requireTenantId(), accountId);
  }

  @ApiOperation({
    summary:
      'Adopt several library templates (submit = start a background run)',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Without \`submit\` (default): adopts each listed entry as a local draft on ONE
account's WABA (idempotent). Nothing is sent to Meta. Per-item outcomes:
\`adopted\`, \`existing\`, \`failed\` (with the error).

With \`submit: true\`: starts a **background submission run** and returns it —
the same as \`POST library/bulk-jobs\` (kept here for clients written before
runs existed).
    `.trim(),
  })
  @ApiOkResponse({ description: 'Per-entry outcomes, or the started run.' })
  @Post('library/bulk')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIBRARY_BULK_THROTTLE)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  bulkLibrary(
    @Body() dto: BulkLibraryTemplatesDto,
    @CurrentUser('id') userId: string,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return dto.submit === true
      ? this.bulkJobs.start(tenantId, dto, userId)
      : this.library_.bulk(tenantId, dto, userId);
  }

  @ApiOperation({
    summary: 'Submit several library templates to Meta (background run)',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Creates a run for ONE account's WABA and returns at once (202). A background
worker adopts each entry as this clinic's own copy on that WABA and submits it
to Meta. The library is only the content: **each WABA's copy is reviewed and
approved by Meta separately** — nothing here is an approval.

- **Paced:** at most \`WHATSAPP_TEMPLATE_CREATES_PER_HOUR\` (default 60; Meta's cap
  is 100) template creations per WABA per rolling hour; the run waits and
  continues by itself.
- **Safe retries:** a throttled / unavailable Meta answer backs off and resumes;
  a template is never created twice (Meta refuses a duplicate name + language).
- **Stops** on answers that would repeat (token or permission refused, the WABA's
  template cap, an unknown outcome): \`stoppedReason\` says why;
  \`POST library/bulk-jobs/:id/resume\` continues with the items not attempted.
- **Durable:** each item's outcome is stored as it happens; poll
  \`GET library/bulk-jobs/:id\`.

One active run per WABA (409 \`BULK_JOB_ACTIVE\` with the running \`jobId\`).
    `.trim(),
  })
  @ApiUnprocessableEntityResponse({
    description:
      'NO_TARGET_WABA (no connected account/WABA), UNKNOWN_LIBRARY_KEY, or QUEUE_UNAVAILABLE.',
    schema: S_ERROR,
  })
  @Post('library/bulk-jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIBRARY_BULK_THROTTLE)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  startBulkJob(
    @Body() dto: BulkLibraryTemplatesDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.bulkJobs.start(this.ctx.requireTenantId(), dto, userId);
  }

  @ApiOperation({
    summary: 'Recent library submission runs (newest first, at most 20)',
  })
  @ApiQuery({ name: 'accountId', required: false })
  @Get('library/bulk-jobs')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  listBulkJobs(
    @Query('accountId', new ParseUUIDPipe({ optional: true }))
    accountId?: string,
  ) {
    return this.bulkJobs.list(this.ctx.requireTenantId(), accountId);
  }

  @ApiOperation({ summary: 'One library submission run, with every item' })
  @Get('library/bulk-jobs/:jobId')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  getBulkJob(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.bulkJobs.get(this.ctx.requireTenantId(), jobId);
  }

  @ApiOperation({
    summary: 'Resume a stopped or cancelled run (its not-attempted items)',
  })
  @Post('library/bulk-jobs/:jobId/resume')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIBRARY_BULK_THROTTLE)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  resumeBulkJob(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.bulkJobs.resume(this.ctx.requireTenantId(), jobId);
  }

  @ApiOperation({
    summary: 'Cancel a run before its remaining items are sent',
  })
  @Post('library/bulk-jobs/:jobId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  cancelBulkJob(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.bulkJobs.cancel(this.ctx.requireTenantId(), jobId);
  }

  @ApiOperation({
    summary: 'Adopt a library template as a draft',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Copies the catalog entry into this clinic's templates as a **local draft**.
**Nothing is sent to Meta** — the owner reviews it and submits it with
\`POST :id/submit\`. Idempotent: adopting an already adopted entry returns the
existing copy unchanged (\`created: false\`). 409 if a different template already
uses the entry's name.
    `.trim(),
  })
  @ApiParam({
    name: 'key',
    type: 'string',
    example: 'appointment_reminder_24h',
  })
  @ApiCreatedResponse({
    description: 'The draft, and whether it was created by this call.',
  })
  @ApiConflictResponse({
    description: 'A different template already uses this name.',
    schema: S_ERROR,
  })
  @Post('library/:key/adopt')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  adoptLibrary(
    @Param('key') key: string,
    @Body() dto: AdoptLibraryTemplateDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.library_.adopt(this.ctx.requireTenantId(), key, dto, userId);
  }

  @ApiOperation({
    summary: 'Apply a newer library revision to an adopted draft',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Replaces the text of an adopted **draft** with the current catalog revision. Never
automatic; never allowed once the template has been submitted (edit and resubmit
instead). The clinic's phone / offer link and data-source choices are kept.
    `.trim(),
  })
  @ApiParam({ name: 'key', type: 'string' })
  @ApiOkResponse({ description: 'The updated draft.', schema: S_TEMPLATE })
  @Post('library/:key/apply-update')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  applyLibraryUpdate(
    @Param('key') key: string,
    @CurrentUser('id') userId: string,
    @Body() dto: ApplyLibraryUpdateDto,
  ) {
    return this.library_.applyUpdate(
      this.ctx.requireTenantId(),
      key,
      userId,
      dto.accountId,
    );
  }

  @ApiOperation({
    summary: 'List templates',
    description: `**Protected — requires \`whatsapp.templates.read\`. Clinic must be active.** Tenant-scoped, filter by status/category/language/search.`,
  })
  @ApiOkResponse({
    description: 'Paginated templates.',
    schema: S_TEMPLATE_LIST,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `whatsapp.templates.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get()
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  findAll(@Query() filter: WhatsappTemplateFilterDto) {
    return this.templates.findAll(this.ctx.requireTenantId(), filter);
  }

  @ApiOperation({
    summary: 'Get template details',
    description: `**Protected — \`whatsapp.templates.read\`. Clinic active.** Foreign-tenant template returns 404.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Template details.', schema: S_TEMPLATE })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `whatsapp.templates.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Template not found.', schema: S_ERROR })
  @Get(':id')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_READ)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.templates.findOneView(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Submit a draft template to Meta for review',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

The owner's explicit decision to send a **draft** (e.g. an adopted library
template) to Meta. Runs the same pre-submission checks as create, calls Meta
first, then records **Meta's** id, status and category. The result is normally
\`pending_review\`; it is never \`approved\` until Meta says so.
Same failure shapes as create: 409 (already on Meta), 422 with Meta's own words,
or "outcome unknown — refresh" after a timeout. 409 if it was already submitted.
Optional body \`accountId\`: the account whose WABA the clinic is viewing. When the
draft's copy belongs to another WABA the call is refused with 409 \`SUBMIT_WABA_MISMATCH\`
and nothing is sent to Meta.
    `.trim(),
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({
    description: 'The template as Meta now reports it.',
    schema: S_TEMPLATE,
  })
  @ApiConflictResponse({ description: 'Already submitted.', schema: S_ERROR })
  @ApiUnprocessableEntityResponse({
    description: 'Failed validation or Meta refused it.',
    schema: S_ERROR,
  })
  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @Body() dto: SubmitWhatsappTemplateDto = {},
  ) {
    return this.templates.submit(
      this.ctx.requireTenantId(),
      id,
      userId,
      'single',
      dto?.accountId,
    );
  }

  @ApiOperation({
    summary: 'Edit a rejected or paused template and resubmit it',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Sends the corrected components to Meta (\`POST /{template_id}\`) and puts the
template back into review. Allowed only while the template is \`rejected\` or
\`paused\`; an approved template is live, so changing it means creating a new one.
The status afterwards is whatever Meta reports (read back), never invented.
    `.trim(),
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({
    description: 'The resubmitted template.',
    schema: S_TEMPLATE,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Not rejected/paused, failed validation, or Meta refused the edit.',
    schema: S_ERROR,
  })
  @Post(':id/resubmit')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  resubmit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResubmitWhatsappTemplateDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.templates.resubmit(this.ctx.requireTenantId(), id, dto, userId);
  }

  @ApiOperation({
    summary: "Refresh one template's status from Meta",
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Re-reads this template's verdict from Meta (a read-only \`GET\`) and mirrors it.
Safe to repeat: it cannot create or alter anything on Meta. If Meta cannot be
reached the call fails and the **last known status is left untouched**: the
response is an error, never an invented status. If Meta no longer has the
template it is removed from the list (404).
    `.trim(),
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({
    description: 'The template with its freshly reconciled status.',
    schema: S_TEMPLATE,
  })
  @ApiNotFoundResponse({
    description: 'Template not found, or gone from Meta.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Never submitted to Meta, account unusable, or Meta unreachable (see `context.meta`).',
    schema: S_ERROR,
  })
  @Post(':id/refresh')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  refresh(@Param('id', ParseUUIDPipe) id: string) {
    return this.templates.refresh(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Bind placeholders to data sources',
    description: `
**Protected, requires \`whatsapp.templates.manage\`.**

Chooses which trusted value fills each placeholder when this template is sent by
a notification rule (\`{{1}}\` is the patient name, \`{{2}}\` the appointment
date, ...). Values are resolved on the server from the appointment, clinic and
customer, never from the request. An empty \`mapping\` clears the binding.
    `.trim(),
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({
    description: 'Template with the new binding.',
    schema: S_TEMPLATE,
  })
  @Put(':id/variable-mapping')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  setVariableMapping(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTemplateVariableMappingDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.templates.setVariableMapping(
      this.ctx.requireTenantId(),
      id,
      dto.mapping,
      userId,
    );
  }

  @ApiOperation({
    summary: 'Update a template',
    description: `**Protected — \`whatsapp.templates.manage\`. Clinic active.** Partial update.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Template updated.', schema: S_TEMPLATE })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `whatsapp.templates.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Template not found.', schema: S_ERROR })
  @Patch(':id')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWhatsappTemplateDto,
  ) {
    return this.templates.update(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: 'Set template review status',
    description: `
**Protected — requires \`whatsapp.templates.manage\`. Clinic must be active.**

Tracks the approval lifecycle: \`draft\` → \`pending_review\` → \`rejected\` or
\`disabled\`. Only \`approved\` templates can be sent.

**\`approved\` cannot be set here (GAP-002).** It is reachable ONLY through
WhatsApp/Meta's own review callback — never via this endpoint, regardless of
caller or permission. Attempting to set it is refused with 403.

**Who can call this:** Owner, Manager (\`whatsapp.templates.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['status'],
      properties: {
        status: {
          type: 'string',
          enum: WHATSAPP_TEMPLATE_STATUSES as unknown as string[],
          description:
            '`approved` is rejected — see the operation description.',
        },
      },
    },
  })
  @ApiOkResponse({ description: 'Status updated.', schema: S_TEMPLATE })
  @ApiBadRequestResponse({
    description: 'Invalid status value.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `whatsapp.templates.manage`, the clinic is inactive, or `status` was `approved` (GAP-002 — Meta-callback-only).',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Template not found.', schema: S_ERROR })
  @Patch(':id/status')
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('status') status: string,
  ) {
    return this.templates.setStatus(this.ctx.requireTenantId(), id, status);
  }

  @ApiOperation({
    summary: 'Delete a template (soft)',
    description: `**Protected — \`whatsapp.templates.manage\`. Clinic active.** Soft-deletes the template.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiNoContentResponse({ description: 'Template deleted.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `whatsapp.templates.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({ description: 'Template not found.', schema: S_ERROR })
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.WHATSAPP_TEMPLATES_MANAGE)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.templates.remove(this.ctx.requireTenantId(), id);
  }

  // ─────────────────────────── Messaging ─────────────────────────────────── //

  @ApiOperation({
    summary: 'Send a template message',
    description: `
**Protected — requires \`whatsapp.send\`. Clinic must be active.**

Sends an **approved** template to one recipient (\`contactId\` | \`customerId\` |
\`toWaId\`) via the provider abstraction (no real provider implemented). The
outcome is recorded on \`notification_logs\` (channel WHATSAPP) for analytics.

**Failure scenarios:** template not approved (422), no active account (404/422),
no recipient supplied (400), recipient not found (404).

**Who can call this:** Owner, Manager, Receptionist (\`whatsapp.send\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({
    description: 'Message dispatched; outcome logged.',
    schema: S_SEND_RESULT,
  })
  @ApiBadRequestResponse({
    description: 'No/invalid recipient.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `whatsapp.send`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Template, account, or recipient not found.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Template not approved, or account inactive.',
    schema: S_ERROR,
  })
  @Post(':id/send')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PERMISSION.WHATSAPP_SEND)
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendTemplateMessageDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // IDM-08: with an Idempotency-Key a repeat / retry never sends twice.
    // Without one the previous behaviour is unchanged (older clients).
    const key = parseIdempotencyKey(idempotencyKey);
    const tenantId = this.ctx.requireTenantId();
    return key
      ? this.execution.sendTemplateMessageOnce(tenantId, id, dto, key)
      : this.execution.sendTemplateMessage(tenantId, id, dto);
  }

  @ApiOperation({
    summary: 'Schedule a template message',
    description: `
**Protected — requires \`whatsapp.send\`. Clinic must be active.**

Validates account/template/recipient and records a \`QUEUED\` log for a future
send at \`scheduledAt\` (required). Queue-ready seam — production enqueues a
BullMQ delayed job carrying the send params.

**Who can call this:** Owner, Manager, Receptionist (\`whatsapp.send\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Template UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({
    description: 'Message queued.',
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', example: 'QUEUED' },
        scheduledAt: { type: 'string', format: 'date-time' },
        logId: { type: 'string', format: 'uuid' },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Missing scheduledAt / recipient.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `whatsapp.send`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Template, account, or recipient not found.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Template not approved, or account inactive.',
    schema: S_ERROR,
  })
  @Post(':id/schedule')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PERMISSION.WHATSAPP_SEND)
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendTemplateMessageDto,
  ) {
    return this.execution.scheduleMessage(this.ctx.requireTenantId(), id, dto);
  }
}
