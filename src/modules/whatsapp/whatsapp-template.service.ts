import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, ILike, Repository } from 'typeorm';

import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

<<<<<<< HEAD
import { CreateWhatsappTemplateDto, WhatsappTemplateComponentDto } from './dto/create-whatsapp-template.dto';
=======
import {
  CreateWhatsappTemplateDto,
  WhatsappTemplateComponentDto,
} from './dto/create-whatsapp-template.dto';
import { ValidateWhatsappTemplateDto } from './dto/validate-whatsapp-template.dto';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { UpdateWhatsappTemplateDto } from './dto/update-whatsapp-template.dto';
import { WhatsappTemplateFilterDto } from './dto/whatsapp-template-filter.dto';
import { MetaGraphClient, MetaTemplateComponentInput } from './meta/meta-graph.client';
import { WhatsappAccountResolver } from './routing/whatsapp-account.resolver';
import { mapMetaTemplateStatus } from './template-status.util';
import { extractRequiredVariables } from './template-variables.util';
import {
  MetaErrorPublicContext,
  MetaGraphClient,
  MetaTemplate,
  MetaTemplateComponentInput,
} from './meta/meta-graph.client';
import {
  ResolvedWhatsappAccount,
  WhatsappAccountResolver,
} from './routing/whatsapp-account.resolver';
import {
  mapMetaTemplateStatus,
  normalizeRejectionReason,
} from './template-status.util';
import {
  isFillableDynamicUrl,
  orderedBodyParameters,
  unsupportedTemplateShape,
  urlButtonParameters,
} from './template-variables.util';
import { applyRemoteTemplate } from './template-mirror.util';
import {
  TemplateIssue,
  TemplateValidationResult,
  validateTemplateAuthoring,
} from './template-authoring.validator';
import { metaToAuthoringComponents } from './template-components.util';
import { computeReadiness, TemplateReadiness } from './template-readiness';
import { ResubmitWhatsappTemplateDto } from './dto/resubmit-whatsapp-template.dto';
import {
  containsClinicalTerm,
  findProhibitedIdentifiers,
} from '../../common/utils/prohibited-content.util';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import {
  fixedSourceValue,
  isFixedSource,
  WHATSAPP_BUTTON_PARAM_PREFIX,
  WHATSAPP_FIXED_VALUE_MAX,
  WHATSAPP_TEMPLATE_AUDIT_ACTION,
  WHATSAPP_TEMPLATE_STALE_AFTER_MS,
  WHATSAPP_TEMPLATE_STATUS,
  WHATSAPP_TEMPLATE_STATUSES,
  WHATSAPP_TEMPLATE_VARIABLE_SOURCE,
  WHATSAPP_TEMPLATE_VARIABLE_SOURCES,
} from './whatsapp.constants';

const PG_UNIQUE_VIOLATION = '23505';
/** Meta: "Content in This Language Already Exists" — code 100, subcode 2388024. */
const META_DUPLICATE_SUBCODE = 2388024;

/** What the API returns for a template: the row, a safe account, and freshness. */
export type WhatsappTemplateView = Omit<
  WhatsappTemplate,
  'whatsapp_account'
> & {
  whatsapp_account?: {
    id: string;
    display_phone_number?: string | null;
    verified_name?: string | null;
    connection_status?: string | null;
    is_active?: boolean | null;
  } | null;
  /**
   * True when the status shown is older than we are willing to present as
   * current (never reconciled, or reconciled long ago). The UI must say "needs
   * refresh" — it must not silently show an old verdict as if it were live.
   */
  needs_refresh: boolean;
  /**
   * Can this template send RIGHT NOW, and if not, why. The same calculation the
   * server uses before switching an automation on — the UI explains with it but
   * never decides with it.
   */
  readiness: TemplateReadiness;
};

/**
 * WhatsApp message templates. Unique per (tenant, name, language).
 *
 * Templates are META'S data. `create` therefore SUBMITS to Meta first and only
 * persists once Meta has accepted — the local row is a mirror of something that
 * really exists on the WABA, exactly like the rows
 * `WhatsappTemplateSyncService` writes. The two paths deliberately produce the
 * same stored shape (`{ components: [...] }`, Meta-derived status, Meta's id in
 * `provider_template_id`), so nothing downstream needs to know which one
 * created a row.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }`; a referenced
 * account is re-validated against the tenant; the WABA written to a row is
 * always the one on the tenant's own resolved account, never client input.
 */
@Injectable()
export class WhatsappTemplateService {
  private readonly logger = new Logger('WhatsappTemplateService');

<<<<<<< HEAD
=======
  /**
   * In-flight creates, keyed tenant|name|language. A double click (or a client
   * retry racing its own first attempt) arrives while the first request is
   * still waiting on Meta; without this both pass the duplicate check and both
   * POST. Process-local on purpose — across instances the duplicate rejection
   * from Meta and the unique constraint are the backstops.
   */
  private readonly inFlightCreates = new Map<
    string,
    Promise<WhatsappTemplate>
  >();

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  constructor(
    @InjectRepository(WhatsappTemplate)
    private readonly templates: Repository<WhatsappTemplate>,
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
<<<<<<< HEAD
    private readonly graph: MetaGraphClient,
    private readonly resolver: WhatsappAccountResolver,
  ) {}

=======
    @InjectRepository(NotificationTemplate)
    private readonly notificationTemplates: Repository<NotificationTemplate>,
    private readonly graph: MetaGraphClient,
    private readonly resolver: WhatsappAccountResolver,
    private readonly audit: ActivityAuditService,
  ) {}

  // ─────────────────────────────── Authoring ─────────────────────────────── //

  /** Dry-run of the pre-submission checks. No Meta call, no DB write. */
  validate(dto: ValidateWhatsappTemplateDto): TemplateValidationResult {
    return validateTemplateAuthoring({
      category: dto.category,
      components: dto.components ?? [],
    });
  }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  /**
   * Creates the template ON META, then mirrors it locally.
   *
   * Order matters and is the whole point: Meta is called BEFORE anything is
   * written. A failure therefore leaves no row at all, rather than a local
   * "draft" that looks like a template but exists nowhere Meta can see — that
   * orphan state is what made the previous local-only create misleading (the
   * row could never become sendable, because only Meta may write `approved`).
   */
<<<<<<< HEAD
  async create(tenantId: string, dto: CreateWhatsappTemplateDto): Promise<WhatsappTemplate> {
=======
  async create(
    tenantId: string,
    dto: CreateWhatsappTemplateDto,
  ): Promise<WhatsappTemplate> {
    const key = `${tenantId}|${dto.name}|${dto.language}`;
    const running = this.inFlightCreates.get(key);
    if (running) return running;

    const attempt = this.createOnce(tenantId, dto).finally(() => {
      this.inFlightCreates.delete(key);
    });
    this.inFlightCreates.set(key, attempt);
    return attempt;
  }

  private async createOnce(
    tenantId: string,
    dto: CreateWhatsappTemplateDto,
  ): Promise<WhatsappTemplate> {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (dto.accountId) await this.assertAccount(tenantId, dto.accountId);

    this.assertValidOrThrow(
      validateTemplateAuthoring({
        category: dto.category,
        components: dto.components,
      }),
    );

    // `withDeleted`: the unique key (tenant, name, language) also covers
    // soft-deleted rows. A tombstone is REVIVED below instead of colliding.
    const existing = await this.templates.findOne({
      where: {
        tenant: { id: tenantId },
        name: dto.name,
        language: dto.language,
      },
      withDeleted: true,
    });
    if (existing && !existing.deleted_at) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A template with this name and language already exists',
      });
    }

    const components = this.toMetaComponents(dto.components);
<<<<<<< HEAD
=======
    // Checked BEFORE Meta is called: a bad binding must not leave a template
    // on the WABA that we then refuse to mirror.
    if (dto.variableMapping) {
      this.assertValidMapping(
        this.declaredPlaceholders({ components }),
        dto.variableMapping,
      );
    }
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    // Resolve the tenant's own connected account. This is the ONLY source of a
    // WABA id and an access token — both are read from the tenant's row and
    // never accepted from the request, so a caller cannot aim a template at
    // someone else's WABA.
    const account = dto.accountId
      ? await this.resolver.byId(tenantId, dto.accountId)
      : await this.resolver.forTenant(tenantId);

    if (!account.wabaId || !account.accessToken) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp account has no connected WhatsApp Business Account. Connect WhatsApp before creating a template.',
      });
    }

<<<<<<< HEAD
    const created = await this.graph.createTemplate(account.wabaId, account.accessToken, {
      name: dto.name,
      language: dto.language,
      category: dto.category,
      components,
    });

    const template = this.templates.create({
      tenant: { id: tenantId } as Tenant,
      whatsapp_account: { id: account.id } as WhatsappAccount,
      name: dto.name,
      language: dto.language,
      // Meta may RE-CATEGORISE on submission (a "utility" template that reads
      // as marketing comes back MARKETING). Its answer wins over the request.
      category: created.category ?? dto.category,
      components: { components },
      provider_template_id: created.id,
      waba_id: account.wabaId,
      // Meta's own verdict — normally PENDING. Never the client's, never a
      // local default: `getSendableTemplate` trusts `approved` unconditionally.
      status: mapMetaTemplateStatus(created.status, (unknown) =>
        this.logger.warn(
          `Unknown Meta template status "${unknown}" on create — treating as pending (not sendable)`,
        ),
      ),
      last_synced_at: new Date(),
    });

    const saved = await this.templates.save(template);
=======
    const created = await this.submitToMeta(account, dto, components);

    const row =
      existing ?? this.templates.create({ tenant: { id: tenantId } as Tenant });
    row.deleted_at = null as unknown as undefined;
    row.whatsapp_account = { id: account.id } as WhatsappAccount;
    row.name = dto.name;
    row.language = dto.language;
    // Meta may RE-CATEGORISE on submission (a "utility" template that reads
    // as marketing comes back MARKETING). Its answer wins over the request.
    row.category = created.category ?? dto.category;
    row.components = { components, parameter_format: 'POSITIONAL' };
    row.provider_template_id = created.id;
    row.waba_id = account.wabaId;
    // Meta's own verdict — normally PENDING. Never the client's, never a local
    // default: `getSendableTemplate` trusts `approved` unconditionally.
    row.status = mapMetaTemplateStatus(created.status, (unknown) =>
      this.logger.warn(
        `Unknown Meta template status "${unknown}" on create — treating as pending (not sendable)`,
      ),
    );
    row.rejected_reason = normalizeRejectionReason(created.rejectedReason);
    row.variable_mapping =
      dto.variableMapping && Object.keys(dto.variableMapping).length > 0
        ? dto.variableMapping
        : undefined;
    row.last_synced_at = new Date();

    let saved: WhatsappTemplate;
    try {
      saved = await this.templates.save(row);
    } catch (err) {
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        // A concurrent request on another instance won the insert race. Meta
        // has exactly one template, so return the winner rather than fail.
        const winner = await this.templates.findOne({
          where: {
            tenant: { id: tenantId },
            name: dto.name,
            language: dto.language,
          },
        });
        if (winner) return winner;
      }
      throw err;
    }
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    this.logger.log(
      `Tenant ${tenantId} created template "${dto.name}" (${dto.language}) on waba=${account.wabaId} — meta id ${created.id}, status ${saved.status}`,
    );
    return saved;
  }

  /**
   * The Meta POST, with the three failure shapes handled distinctly:
   *
   *  - duplicate  → 409 (Meta already has this name+language);
   *  - ambiguous (timeout / network) → the template MAY exist. Look it up by
   *    name; if found, adopt it as the result. If the lookup also fails the
   *    outcome is genuinely unknown, and the error SAYS so — the user is told
   *    to refresh, not to submit again;
   *  - anything else → surfaced with Meta's own words (`publicContext.meta`).
   */
  private async submitToMeta(
    account: ResolvedWhatsappAccount,
    dto: Pick<CreateWhatsappTemplateDto, 'name' | 'language' | 'category'>,
    components: MetaTemplateComponentInput[],
  ): Promise<{
    id: string;
    status?: string;
    category?: string;
    rejectedReason?: string;
  }> {
    try {
      return await this.graph.createTemplate(
        account.wabaId!,
        account.accessToken!,
        {
          name: dto.name,
          language: dto.language,
          category: dto.category,
          components,
        },
      );
    } catch (err) {
      const meta = this.metaContext(err);

      if (
        meta?.metaCode === 100 &&
        (meta.metaSubcode === META_DUPLICATE_SUBCODE ||
          /already exists/i.test(meta.metaTitle ?? '') ||
          /already exists/i.test(meta.metaDetail ?? ''))
      ) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'A template with this name and language already exists on your WhatsApp Business Account.',
          publicContext: { meta },
        });
      }

      if (meta && (meta.kind === 'timeout' || meta.kind === 'network')) {
        const adopted = await this.tryAdoptByName(account, dto);
        if (adopted) {
          this.logger.warn(
            `Template "${dto.name}" (${dto.language}) create had an ambiguous outcome (${meta.kind}) but was found on Meta — adopted id ${adopted.id}`,
          );
          return {
            id: adopted.id,
            status: adopted.status,
            category: adopted.category,
            rejectedReason: adopted.rejectedReason,
          };
        }
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'Meta did not confirm the request in time, so we cannot tell whether the template was created. Do not submit it again — use "Refresh status" in a minute to check.',
          publicContext: { meta: { ...meta, outcomeUnknown: true } },
        });
      }
      throw err;
    }
  }

  private async tryAdoptByName(
    account: ResolvedWhatsappAccount,
    dto: Pick<CreateWhatsappTemplateDto, 'name' | 'language'>,
  ): Promise<MetaTemplate | undefined> {
    try {
      const found = await this.graph.findTemplatesByName(
        account.wabaId!,
        account.accessToken!,
        dto.name,
      );
      const want = dto.language.toLowerCase().replace('-', '_');
      return found.find(
        (t) => t.language.toLowerCase().replace('-', '_') === want,
      );
    } catch {
      return undefined;
    }
  }

  private metaContext(err: unknown): MetaErrorPublicContext | undefined {
    return (err as AppError)?.publicContext?.meta as
      | MetaErrorPublicContext
      | undefined;
  }

  /**
   * Closed-vocabulary check shared by create and `setVariableMapping`: every
   * key must be a placeholder the template declares, every value one of the
   * known sources. A binding can neither introduce a value Meta has no slot
   * for nor name an arbitrary field of the appointment or customer.
   */
  private assertValidMapping(
    declared: string[],
    mapping: Record<string, string>,
  ): void {
    for (const [name, source] of Object.entries(mapping)) {
      if (!declared.includes(name)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `The template has no placeholder {{${name}}}.`,
          publicContext: { placeholder: name, declared },
        });
      }
      const isButton = name.startsWith(WHATSAPP_BUTTON_PARAM_PREFIX);

      if (isFixedSource(source)) {
        this.assertValidFixedValue(name, source);
        continue;
      }
      if (!WHATSAPP_TEMPLATE_VARIABLE_SOURCES.includes(source as never)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `"${source}" is not an available data source.`,
          publicContext: { placeholder: name, source },
        });
      }
      // A link-button parameter becomes part of a URL the patient taps, and the
      // reschedule token is a secret: neither may cross over. A patient's name
      // must never be written into a link, and the token must never be printed
      // as message text.
      const isSecureLink =
        source === WHATSAPP_TEMPLATE_VARIABLE_SOURCE.RESCHEDULE_TOKEN;
      if (isButton !== isSecureLink) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: isButton
            ? `A link button can only be filled with its secure appointment link, not "${source}".`
            : 'The secure appointment link can only be used for a link button.',
          publicContext: { placeholder: name, source },
        });
      }
    }
  }

  /**
   * A clinic-typed constant (`fixed:<text>`): short, single-line, no braces, and
   * held to the same outbound rule as every other value — no national IDs and
   * no clinical vocabulary. Checked when SAVED so the clinic hears about it now,
   * not when the first message is refused at send time.
   */
  private assertValidFixedValue(name: string, source: string): void {
    const value = fixedSourceValue(source);
    const fail = (message: string): never => {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message,
        publicContext: { placeholder: name, source: 'fixed' },
      });
    };
    if (name.startsWith(WHATSAPP_BUTTON_PARAM_PREFIX)) {
      fail('A link button cannot be filled with typed text.');
    }
    if (!value) fail(`Enter the text for {{${name}}}.`);
    const v = value as string;
    if (v.length > WHATSAPP_FIXED_VALUE_MAX) {
      fail(
        `The text for {{${name}}} is too long (max ${WHATSAPP_FIXED_VALUE_MAX} characters).`,
      );
    }
    if (/[\r\n\t{}]/.test(v) || / {4,}/.test(v)) {
      fail(
        `The text for {{${name}}} must be one line and cannot contain braces.`,
      );
    }
    if (findProhibitedIdentifiers(v).length > 0 || containsClinicalTerm(v)) {
      fail(
        `The text for {{${name}}} contains an identifier or medical wording that cannot be sent over WhatsApp.`,
      );
    }
  }

  /** Body placeholders plus the dynamic URL buttons' keys (`button_<i>`). */
  private declaredPlaceholders(components: unknown): string[] {
    return [
      ...orderedBodyParameters(components),
      ...urlButtonParameters(components).map((p) => p.key),
    ];
  }

  // ──────────────────────── Draft submission / resubmission ──────────────────────── //

  /**
   * Submits a local DRAFT (e.g. an adopted library template) to Meta.
   *
   * The clinic owner decides: nothing calls this on adoption. The draft is
   * re-validated with the same rules as `create`, Meta is called BEFORE the row
   * changes, and the row then becomes the usual mirror — Meta's id, Meta's
   * status (normally pending), Meta's category (which may differ from the one
   * proposed; Meta's answer wins).
   *
   * Same failure semantics as `create` (409 duplicate, timeout → adopt-by-name or
   * "outcome unknown, refresh", 422 with Meta's own words), and a double click
   * collapses onto one Meta call.
   */
  async submit(
    tenantId: string,
    id: string,
    actorUserId?: string,
  ): Promise<WhatsappTemplateView> {
    const key = `${tenantId}|submit|${id}`;
    const running = this.inFlightSubmits.get(key);
    const attempt =
      running ??
      this.submitOnce(tenantId, id, actorUserId).finally(() => {
        this.inFlightSubmits.delete(key);
      });
    if (!running) this.inFlightSubmits.set(key, attempt);
    await attempt;
    return this.findOneView(tenantId, id);
  }

  private readonly inFlightSubmits = new Map<string, Promise<void>>();

  private async submitOnce(
    tenantId: string,
    id: string,
    actorUserId?: string,
  ): Promise<void> {
    const row = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!row)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });
    if (
      row.status !== WHATSAPP_TEMPLATE_STATUS.DRAFT ||
      row.provider_template_id
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This template was already submitted to Meta.',
        publicContext: {
          reason: 'ALREADY_SUBMITTED',
          templateStatus: row.status,
        },
      });
    }
    if (!row.category) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Choose a category before submitting this template.',
      });
    }

    const validation = validateTemplateAuthoring({
      category: row.category,
      components: metaToAuthoringComponents(row.components),
    });
    this.assertValidOrThrow(validation);

    const components = (
      row.components as { components: MetaTemplateComponentInput[] }
    ).components;
    const account = row.whatsapp_account?.id
      ? await this.resolver.byId(tenantId, row.whatsapp_account.id)
      : await this.resolver.forTenant(tenantId);
    if (!account.wabaId || !account.accessToken) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp account has no connected WhatsApp Business Account. Connect WhatsApp before submitting a template.',
      });
    }

    const created = await this.submitToMeta(
      account,
      { name: row.name, language: row.language, category: row.category },
      components,
    );

    row.whatsapp_account = { id: account.id } as WhatsappAccount;
    row.category = created.category ?? row.category;
    row.provider_template_id = created.id;
    row.waba_id = account.wabaId;
    row.status = mapMetaTemplateStatus(created.status, (unknown) =>
      this.logger.warn(
        `Unknown Meta template status "${unknown}" on submit — treating as pending (not sendable)`,
      ),
    );
    row.rejected_reason = normalizeRejectionReason(created.rejectedReason);
    row.last_synced_at = new Date();
    await this.templates.save(row);

    await this.audit.record({
      tenantId,
      action: WHATSAPP_TEMPLATE_AUDIT_ACTION.SUBMITTED,
      entityType: 'whatsapp_template',
      entityId: row.id,
      entityLabel: row.name,
      actorUserId,
      after: {
        status: row.status,
        category: row.category,
        libraryKey: row.library_key ?? null,
      },
    });
    this.logger.log(
      `Tenant ${tenantId} submitted draft "${row.name}" (${row.language}) — meta id ${created.id}, status ${row.status}`,
    );
  }

  /**
   * Edits a REJECTED or PAUSED template in place on Meta and puts it back into
   * review. This is the "fix it and resubmit" path.
   *
   * Only those two states: an approved template is live and Meta limits how often
   * it may be edited (and re-review can pull it out of service), so changing one
   * means creating a new template. Name and language never change (Meta cannot).
   *
   * The Meta call comes first; the local row moves to `pending_review` only after
   * Meta accepted the edit, and a read-back then replaces that with whatever
   * Meta actually says (best effort — on failure `pending_review` stands, which
   * is not sendable).
   */
  async resubmit(
    tenantId: string,
    id: string,
    dto: ResubmitWhatsappTemplateDto,
    actorUserId?: string,
  ): Promise<WhatsappTemplateView> {
    const row = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!row)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });

    const editable: string[] = [
      WHATSAPP_TEMPLATE_STATUS.REJECTED,
      WHATSAPP_TEMPLATE_STATUS.PAUSED,
    ];
    if (!row.provider_template_id || !editable.includes(row.status)) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Only a rejected or paused template can be edited and resubmitted.',
        publicContext: {
          reason: 'NOT_RESUBMITTABLE',
          templateStatus: row.status,
        },
      });
    }
    const category = dto.category ?? row.category ?? undefined;
    this.assertValidOrThrow(
      validateTemplateAuthoring({ category, components: dto.components }),
    );
    const components = this.toMetaComponents(dto.components);
    const account = await this.accountFor(tenantId, row);

    try {
      await this.graph.editTemplate(
        row.provider_template_id,
        account.accessToken!,
        {
          ...(dto.category ? { category: dto.category } : {}),
          components,
        },
      );
    } catch (err) {
      const meta = this.metaContext(err);
      if (meta && (meta.kind === 'timeout' || meta.kind === 'network')) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'Meta did not confirm the edit in time, so we cannot tell whether it was applied. Use "Refresh status" in a minute to check before editing again.',
          publicContext: { meta: { ...meta, outcomeUnknown: true } },
        });
      }
      throw err;
    }

    row.components = { components, parameter_format: 'POSITIONAL' };
    if (dto.category) row.category = dto.category;
    row.status = WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW;
    row.rejected_reason = null as unknown as undefined;
    row.last_synced_at = new Date();
    await this.templates.save(row);

    await this.audit.record({
      tenantId,
      action: WHATSAPP_TEMPLATE_AUDIT_ACTION.RESUBMITTED,
      entityType: 'whatsapp_template',
      entityId: row.id,
      entityLabel: row.name,
      actorUserId,
      after: { status: row.status, category: row.category ?? null },
    });

    // Replace our optimistic `pending_review` with Meta's own word, if it will say.
    try {
      return await this.refresh(tenantId, id);
    } catch (err) {
      this.logger.warn(
        `Template ${id} read-back after resubmit failed (${(err as Error)?.message}) — staying pending_review`,
      );
      return this.findOneView(tenantId, id);
    }
  }

  private assertValidOrThrow(validation: TemplateValidationResult): void {
    if (validation.valid) return;
    const first = validation.issues.find(
      (i) => i.severity === 'error',
    ) as TemplateIssue;
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: first.suggestion
        ? `${first.message} ${first.suggestion}`
        : first.message,
      publicContext: {
        validation: {
          issues: validation.issues,
          variables: validation.variables,
        },
      },
    });
  }

  // ─────────────────────────────── Reading ───────────────────────────────── //

  async findAll(tenantId: string, filter: WhatsappTemplateFilterDto) {
    const where: FindOptionsWhere<WhatsappTemplate> = {
      tenant: { id: tenantId },
    };
    if (filter.status) where.status = filter.status;
    if (filter.category) where.category = filter.category;
    if (filter.language) where.language = filter.language;
    // Template names are snake_case, so `_` is the common search character:
    // unescaped it is a LIKE wildcard and `a_b` would also match `axb`.
    if (filter.search) {
      where.name = ILike(
        `%${filter.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      );
    }
    if (filter.accountId) where.whatsapp_account = { id: filter.accountId };

    const [rows, total] = await this.templates.findAndCount({
      where,
      // The templates screen shows which connected account/number each
      // template is synced under — load it rather than making the frontend
      // guess from `waba_id` alone. The relation is PROJECTED by `toView`:
      // the raw account row carries the encrypted access-token envelope.
      relations: { whatsapp_account: true },
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return {
      data: rows.map((r) => this.toView(r)),
      total,
      page: filter.page,
      limit: filter.limit,
    };
  }

  /** Raw entity (no relations) — the internal contract other services rely on. */
  async findOne(tenantId: string, id: string): Promise<WhatsappTemplate> {
    const template = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!template) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });
    }
    return template;
  }

  /** API shape for one template (safe account projection + freshness flag). */
  async findOneView(
    tenantId: string,
    id: string,
  ): Promise<WhatsappTemplateView> {
    const template = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!template) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });
    }
    return this.toView(template);
  }

  toView(template: WhatsappTemplate): WhatsappTemplateView {
    const { whatsapp_account: account, ...rest } = template;
    const last = template.last_synced_at
      ? new Date(template.last_synced_at).getTime()
      : 0;
    const needsRefresh =
      !last || Date.now() - last > WHATSAPP_TEMPLATE_STALE_AFTER_MS;
    return {
      ...rest,
      whatsapp_account: account
        ? {
            id: account.id,
            display_phone_number: account.display_phone_number ?? null,
            verified_name: account.verified_name ?? null,
            connection_status: account.connection_status ?? null,
            is_active: account.is_active ?? null,
          }
        : null,
      needs_refresh: needsRefresh,
      readiness: computeReadiness(
        {
          status: template.status,
          components: template.components,
          variable_mapping: template.variable_mapping,
          waba_id: template.waba_id,
          needs_refresh: needsRefresh,
        },
        account,
      ),
    };
  }

  // ─────────────────────────────── Mutation ──────────────────────────────── //

  async update(
    tenantId: string,
    id: string,
    dto: UpdateWhatsappTemplateDto,
  ): Promise<WhatsappTemplate> {
    this.assertNotSettingApproved(dto.status);
    const template = await this.findOne(tenantId, id);

    // A template that exists on Meta is Meta's: its name, language, category
    // and components were reviewed there. Editing the mirror would make the
    // send-time checks (and the UI preview) describe a template that is not
    // the one Meta will actually send — and the next sync would silently
    // revert it. Only a never-submitted local row may be edited.
    const touchesMetaFields =
      dto.name !== undefined ||
      dto.language !== undefined ||
      dto.category !== undefined ||
      dto.components !== undefined;
    if (template.provider_template_id && touchesMetaFields) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This template lives on WhatsApp/Meta and cannot be edited here. Create a new template instead.',
      });
    }

    if (dto.accountId !== undefined) {
      if (dto.accountId) {
        await this.assertAccount(tenantId, dto.accountId);
        template.whatsapp_account = { id: dto.accountId } as WhatsappAccount;
      } else {
        template.whatsapp_account = null as unknown as WhatsappAccount;
      }
    }
    if (dto.name !== undefined) template.name = dto.name;
    if (dto.language !== undefined) template.language = dto.language;
    if (dto.category !== undefined) template.category = dto.category;
    // Local-only edit (Meta is not re-submitted here), but the stored shape
    // must stay the `{ components: [...] }` envelope every reader expects —
    // the send path's variable check and the UI's component viewer both
    // depend on it.
    if (dto.components !== undefined) {
<<<<<<< HEAD
      template.components = { components: this.toMetaComponents(dto.components) };
=======
      template.components = {
        components: this.toMetaComponents(dto.components),
        parameter_format: 'POSITIONAL',
      };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    }
    if (dto.status !== undefined) template.status = dto.status;
    return this.templates.save(template);
  }

  /** Updates the review status (draft/pending_review/rejected/disabled — never approved, see assertNotSettingApproved). */
<<<<<<< HEAD
  async setStatus(tenantId: string, id: string, status: string): Promise<WhatsappTemplate> {
=======
  async setStatus(
    tenantId: string,
    id: string,
    status: string,
  ): Promise<WhatsappTemplate> {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (!WHATSAPP_TEMPLATE_STATUSES.includes(status as never)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Invalid template status',
      });
    }
    this.assertNotSettingApproved(status);
    const template = await this.findOne(tenantId, id);
    template.status = status;
    return this.templates.save(template);
  }

  /**
   * Binds each placeholder to a trusted data source for the notification
   * pipeline. Closed vocabulary (`WHATSAPP_TEMPLATE_VARIABLE_SOURCES`), and
   * every key must be a placeholder the template actually declares — a mapping
   * can neither introduce a value Meta has no slot for nor name an arbitrary
   * field of the appointment.
   */
  async setVariableMapping(
    tenantId: string,
    id: string,
    mapping: Record<string, string>,
    actorUserId?: string,
  ): Promise<WhatsappTemplateView> {
    const template = await this.findOne(tenantId, id);
    this.assertValidMapping(
      this.declaredPlaceholders(template.components),
      mapping,
    );
    template.variable_mapping =
      Object.keys(mapping).length > 0 ? mapping : null;
    await this.templates.save(template);
    await this.audit.record({
      tenantId,
      action: WHATSAPP_TEMPLATE_AUDIT_ACTION.MAPPING_CHANGED,
      entityType: 'whatsapp_template',
      entityId: template.id,
      entityLabel: template.name,
      actorUserId,
      // Placeholder NAMES only: a `fixed:` value is clinic text and stays out of the log.
      after: { placeholders: Object.keys(mapping).sort() },
    });
    return this.findOneView(tenantId, id);
  }

  /**
   * Deletes the template ON META, then removes the mirror row.
   *
   * The previous behaviour — soft-delete locally only — left the template alive
   * on the WABA, where the next sync would find it, fail to match the
   * tombstone and either crash on the unique key or resurrect it. Delete is
   * therefore Meta-first, exactly like create: the row goes only after Meta
   * has confirmed the template is gone (or says it never existed).
   *
   * Refused while a notification template still points at it — deleting would
   * silently break that automation (it would fall back to email at the next
   * send with no one having decided that).
   */
  async remove(tenantId: string, id: string): Promise<void> {
    const template = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!template) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });
    }

    const inUse = await this.notificationTemplates
      .createQueryBuilder('nt')
      .where('nt."tenantId" = :tenantId', { tenantId })
      .andWhere(
        '(nt.provider_template_id = :id OR nt.provider_template_id_ar = :id)',
        { id },
      )
      .getCount();
    if (inUse > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This template is used by a notification template. Unlink it there before deleting.',
        publicContext: { inUse },
      });
    }

    if (template.provider_template_id) {
      const account = await this.accountFor(tenantId, template);
      try {
        await this.graph.deleteTemplate(
          account.wabaId!,
          account.accessToken!,
          template.provider_template_id,
          template.name,
        );
      } catch (err) {
        const meta = this.metaContext(err);
        // Meta saying the template is already gone is the state we want.
        const alreadyGone =
          meta?.httpStatus === 404 ||
          (meta?.metaCode === 100 && meta?.metaSubcode === 33);
        if (!alreadyGone) throw err;
      }
    }
    await this.templates.softRemove(template);
  }

  /**
   * Re-reads ONE template's verdict from Meta — the safe "Refresh status".
   *
   * Read-only on Meta's side (a GET), so it may be repeated freely: it cannot
   * create, duplicate or alter anything there. On any failure (timeout, rate
   * limit, 5xx…) the error propagates and the row is left EXACTLY as it was —
   * the last known verdict stays, `last_synced_at` stays old, and the API's
   * `needs_refresh` keeps saying so. A failed refresh never invents a status.
   *
   * Only a definite "Meta has no such template" changes anything on the
   * negative path, and that is the same outcome a full sync would reach.
   */
  async refresh(tenantId: string, id: string): Promise<WhatsappTemplateView> {
    const template = await this.templates.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!template) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Template not found',
      });
    }
    if (!template.provider_template_id) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This template was never submitted to Meta, so there is no status to refresh.',
      });
    }

    const account = await this.accountFor(tenantId, template);
    const startedAt = new Date();
    const remote = await this.graph.getTemplate(
      template.provider_template_id,
      account.accessToken!,
    );

    if (!remote) {
      await this.templates.softRemove(template);
      throw new AppError(ErrorCode.NOT_FOUND, {
        message:
          'This template no longer exists on WhatsApp/Meta and was removed from the list.',
        publicContext: { reason: 'GONE_ON_META' },
      });
    }

    // Written after our read began (a webhook beat us here): that write is the
    // newer of the two and must stand.
    const newerWrite =
      template.last_synced_at &&
      new Date(template.last_synced_at).getTime() > startedAt.getTime();
    if (!newerWrite) {
      applyRemoteTemplate(template, remote, new Date(), (unknown) =>
        this.logger.warn(
          `Unknown Meta template status "${unknown}" — treating as pending (not sendable)`,
        ),
      );
      await this.templates.save(template);
    }
    return this.findOneView(tenantId, id);
  }

  // ─────────────────────────────── Sending ───────────────────────────────── //

  /**
   * INTERNAL: returns a template that may be SENT, else 422 with the reason.
   *
   * `senderWabaId` — when the caller has already resolved the account it will
   * send from, its WABA. A template belongs to exactly one WABA, and Meta
   * resolves a template name against the sender's WABA: sending through a
   * number on a different WABA would be refused by Meta at best, and at worst
   * hit a same-named template with different content. Refused here instead.
   */
  async getSendableTemplate(
    tenantId: string,
    id: string,
    senderWabaId?: string,
  ): Promise<WhatsappTemplate> {
    const template = await this.findOne(tenantId, id);
    if (template.status !== WHATSAPP_TEMPLATE_STATUS.APPROVED) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Only approved templates can be sent (current: "${template.status}")`,
        publicContext: { templateStatus: template.status },
      });
    }
    if (senderWabaId && template.waba_id && template.waba_id !== senderWabaId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This template belongs to a different WhatsApp Business Account than the number you are sending from.',
        publicContext: { reason: 'WABA_MISMATCH' },
      });
    }
    const unsupported = unsupportedTemplateShape(template.components);
    if (unsupported) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `This template ${unsupported}, so it cannot be sent from here.`,
        publicContext: { reason: 'UNSUPPORTED_TEMPLATE_SHAPE' },
      });
    }
    return template;
  }

  /**
<<<<<<< HEAD
   * GAP-002 — `approved` may only ever be reached via the Meta callback
   * (`WhatsappTemplateSyncService`, which mirrors Meta's own review verdict
   * onto `Repository<WhatsappTemplate>` DIRECTLY — a structurally separate
   * path with no client input, never routed through this service). Every
   * client-facing entry point that can write `status` (create/update/
   * setStatus) funnels through this ONE guard, so a tenant can never
   * self-approve a template Meta never actually reviewed and make it
   * sendable (`getSendableTemplate` above trusts `status === APPROVED`
   * unconditionally, which is exactly what made this exploitable).
=======
   * GAP-002 — `approved` may only ever be reached via Meta itself (the pull
   * sync, the single-template refresh, or the status webhook — all in
   * `WhatsappTemplateSyncService`, which mirrors Meta's own review verdict onto
   * the repository DIRECTLY: a structurally separate path with no client
   * input, never routed through this service). Every client-facing entry point
   * that can write `status` (create/update/setStatus) funnels through this ONE
   * guard, so a tenant can never self-approve a template Meta never actually
   * reviewed and make it sendable (`getSendableTemplate` trusts
   * `status === APPROVED` unconditionally, which is exactly what made this
   * exploitable).
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   */
  private assertNotSettingApproved(status: string | undefined): void {
    if (status === WHATSAPP_TEMPLATE_STATUS.APPROVED) {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message:
<<<<<<< HEAD
          'Templates can only be approved through WhatsApp/Meta\'s review process, not set directly.',
=======
          "Templates can only be approved through WhatsApp/Meta's review process, not set directly.",
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });
    }
  }

<<<<<<< HEAD
  /**
   * Translates the validated DTO into the exact payload Meta accepts, and
   * enforces the cross-field rules class-validator cannot express per-property.
   *
   * The placeholder/example check is the one that matters in practice: Meta
   * rejects a template whose BODY declares `{{1}}` without a matching sample,
   * and its error text is generic enough that the user would be left guessing.
   * `extractRequiredVariables` is reused rather than re-parsed so authoring and
   * the send-time completeness check agree on what a placeholder is.
=======
  // ─────────────────────────────── Internals ─────────────────────────────── //

  /**
   * The account a template's Meta calls must go through: its own account when
   * set (re-validated against the tenant by the resolver), else the tenant's
   * default — and in both cases on the template's OWN WABA. A row that says
   * WABA A can never be read/deleted with a token that belongs to WABA B.
   */
  async accountFor(
    tenantId: string,
    template: WhatsappTemplate,
  ): Promise<ResolvedWhatsappAccount> {
    const accountId = template.whatsapp_account?.id;
    const account = accountId
      ? await this.resolver.byId(tenantId, accountId)
      : await this.resolver.forTenant(tenantId);

    if (!account.wabaId || !account.accessToken) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp account has no connected WhatsApp Business Account.',
      });
    }
    if (template.waba_id && template.waba_id !== account.wabaId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This template belongs to a different WhatsApp Business Account than the connected number.',
        publicContext: { reason: 'WABA_MISMATCH' },
      });
    }
    return account;
  }

  /**
   * Translates the validated DTO into the exact payload Meta accepts. Cross-
   * field rules live in `validateTemplateAuthoring` (run first); the checks
   * here are the structural backstop for callers that bypass it (`update`).
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   */
  private toMetaComponents(
    components: WhatsappTemplateComponentDto[],
  ): MetaTemplateComponentInput[] {
    const bodies = components.filter((c) => c.type === 'BODY');
    if (bodies.length !== 1) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'A template must have exactly one BODY component.',
      });
    }

    const seen = new Set<string>();
    for (const c of components) {
      if (seen.has(c.type)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `Duplicate ${c.type} component — each component type may appear only once.`,
        });
      }
      seen.add(c.type);
    }

    return components.map((c) => this.toMetaComponent(c));
  }

<<<<<<< HEAD
  private toMetaComponent(c: WhatsappTemplateComponentDto): MetaTemplateComponentInput {
=======
  private toMetaComponent(
    c: WhatsappTemplateComponentDto,
  ): MetaTemplateComponentInput {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (c.type === 'BUTTONS') {
      if (!c.buttons || c.buttons.length === 0) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'A BUTTONS component must declare at least one button.',
        });
      }
      return {
        type: 'BUTTONS',
        buttons: c.buttons.map((b) => {
          if (b.type === 'URL' && !b.url?.trim()) {
            throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
              message: `Button "${b.text}" is a URL button but has no url.`,
            });
          }
          if (b.type === 'PHONE_NUMBER' && !b.phoneNumber?.trim()) {
            throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
              message: `Button "${b.text}" is a phone button but has no phone number.`,
            });
          }
<<<<<<< HEAD
=======
          // A link that ends in `{{1}}` needs a complete sample link; without
          // it Meta refuses the template.
          const dynamicExample =
            b.type === 'URL' && isFillableDynamicUrl(b.url) && b.example?.trim()
              ? [b.example.trim()]
              : undefined;
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          return {
            type: b.type as 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER',
            text: b.text,
            ...(b.type === 'URL' ? { url: b.url } : {}),
<<<<<<< HEAD
            ...(b.type === 'PHONE_NUMBER' ? { phone_number: b.phoneNumber } : {}),
=======
            ...(b.type === 'PHONE_NUMBER'
              ? { phone_number: b.phoneNumber }
              : {}),
            ...(dynamicExample ? { example: dynamicExample } : {}),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          };
        }),
      };
    }

    const text = c.text?.trim();
    if (!text) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `The ${c.type} component requires text.`,
      });
    }

<<<<<<< HEAD
    // Reuse the send path's definition of "a placeholder" by handing it the
    // same `{ components: [...] }` envelope the column stores.
    const placeholders = extractRequiredVariables({ components: [{ type: 'BODY', text }] });
    const examples = (c.example ?? []).map((e) => e.trim()).filter((e) => e.length > 0);
=======
    // Placeholders in first-seen order == ascending `{{n}}` order once the
    // authoring validator has run (it rejects any other order), so the sample
    // list the author supplied lines up index-for-index with `{{1}}…{{n}}`.
    const placeholders = orderedBodyParameters({
      components: [{ type: 'BODY', text }],
    });
    const examples = (c.example ?? [])
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    if (placeholders.length > 0 && examples.length !== placeholders.length) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          `The ${c.type} component declares ${placeholders.length} placeholder(s) ` +
          `(${placeholders.map((p) => `{{${p}}}`).join(', ')}) but supplied ${examples.length} example value(s). ` +
          'Meta rejects a template whose placeholders have no sample values.',
<<<<<<< HEAD
        publicContext: { component: c.type, placeholders, suppliedExamples: examples.length },
=======
        publicContext: {
          component: c.type,
          placeholders,
          suppliedExamples: examples.length,
        },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });
    }

    if (c.type === 'FOOTER' && placeholders.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'A FOOTER component cannot contain placeholders.',
      });
    }

    return {
      type: c.type as 'HEADER' | 'BODY' | 'FOOTER',
      ...(c.type === 'HEADER' ? { format: 'TEXT' as const } : {}),
      text,
      // Meta's example shapes differ by component: BODY nests one array per
      // example set, HEADER is a flat list.
      ...(placeholders.length > 0
        ? {
            example:
              c.type === 'BODY'
                ? { body_text: [examples] }
                : { header_text: examples },
          }
        : {}),
    };
  }

<<<<<<< HEAD
  private async assertAccount(tenantId: string, accountId: string): Promise<void> {
=======
  private async assertAccount(
    tenantId: string,
    accountId: string,
  ): Promise<void> {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    const ok = await this.accounts.exists({
      where: { id: accountId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'WhatsApp account not found in this tenant',
      });
    }
  }
}
