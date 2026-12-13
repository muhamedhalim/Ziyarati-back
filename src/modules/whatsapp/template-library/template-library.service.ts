import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { WhatsappTemplate } from '../../../entities/WhatsApp/WhatsappTemplate';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { normalizeE164 } from '../template-components.util';
import {
  orderedBodyParameters,
  urlButtonParameters,
} from '../template-variables.util';
import {
  WhatsappTemplateService,
  WhatsappTemplateView,
} from '../whatsapp-template.service';
import {
  WHATSAPP_CONNECTION_STATUS,
  WHATSAPP_TEMPLATE_AUDIT_ACTION,
  WHATSAPP_TEMPLATE_STATUS,
} from '../whatsapp.constants';
import { AdoptLibraryTemplateDto } from '../dto/adopt-library-template.dto';
import { BulkLibraryTemplatesDto } from '../dto/bulk-library-templates.dto';
import { bulkItemError } from './bulk-outcome.util';
import { stampMetaClocks } from '../template-mirror.util';
import {
  APP_URL_TOKEN,
  buildLibraryComponents,
  findLibraryTemplate,
  LibraryInstallValues,
  LibraryTemplateDef,
  TEMPLATE_LIBRARY,
} from './template-library.catalog';

const PG_UNIQUE_VIOLATION = '23505';

export type LibraryBulkOutcome =
  /** A draft was created by this call (not submitted). */
  | 'adopted'
  /** The clinic already had this copy on that WABA; left as it was. */
  | 'existing'
  /** Sent to Meta for review by this call. `status` is Meta's answer (normally pending). */
  | 'submitted'
  /** The copy was already with Meta (any status); not sent again. */
  | 'already_submitted'
  /** Adopted, but not sent because an earlier Meta answer stopped the batch. */
  | 'not_attempted'
  | 'failed';

export interface LibraryBulkItem {
  key: string;
  outcome: LibraryBulkOutcome;
  templateId?: string;
  /** The copy's status after this call — Meta's, never assumed. */
  status?: string;
  error?: { code: string; message: string; reason?: string };
}

export interface LibraryBulkResult {
  accountId: string | null;
  wabaId: string | null;
  submitRequested: boolean;
  /** Why the batch stopped calling Meta, when it did. */
  stoppedReason: string | null;
  items: LibraryBulkItem[];
}

/** One catalog entry as the API shows it, with the clinic's copy (if any) attached. */
export interface LibraryEntryView {
  key: string;
  /** Shared by the Arabic and English copies of the same message. */
  family: string;
  version: number;
  /** The library section it is browsed under (one of `LIBRARY_GROUPS`). */
  group: string;
  /** Internal display name / purpose, in both UI languages. */
  title: { ar: string; en: string };
  description: { ar: string; en: string };
  /** When the occasion falls (Hijri occasions carry no Gregorian date). */
  occasion: LibraryTemplateDef['occasion'] | null;
  header: string | null;
  name: string;
  language: string;
  /** What we propose. Meta decides; the adopted copy's `category` is Meta's answer. */
  proposed_category: string;
  category_rationale: string;
  purpose_key: string;
  body: string;
  body_examples: string[];
  footer: string | null;
  buttons: Array<{ type: string; text: string }>;
  /** Placeholder → default data source (a missing key = the clinic must choose). */
  variables: Array<{ placeholder: string; source: string | null }>;
  /** The clinic's own copy, or `null` while it has not been adopted. */
  adopted: WhatsappTemplateView | null;
  /** A newer catalog version exists than the one the copy was taken from. */
  update_available: boolean;
  /** Another (non-library) template already uses this name — adoption would collide. */
  name_conflict: boolean;
}

/**
 * The WhatsApp template library: adoption of the versioned catalog
 * (`template-library.catalog.ts`) into a clinic's own draft templates.
 *
 * What this guarantees:
 *  - NOTHING is sent to Meta here. Adoption creates a local `draft`; submitting
 *    is a separate, explicit, per-template action (`WhatsappTemplateService.submit`).
 *  - Idempotent: a clinic holds at most one live row per catalog entry
 *    (partial unique index), so a double click or two instances racing converge
 *    on one row.
 *  - A catalog revision never overwrites a clinic's edits: it is OFFERED
 *    (`update_available`) and only applied on an explicit request, and only to a
 *    draft that has not been submitted.
 *  - Tenant isolation: every query is scoped by the tenant from the request
 *    context; an account id from the client is re-validated against that tenant.
 */
@Injectable()
export class WhatsappTemplateLibraryService {
  private readonly logger = new Logger('WhatsappTemplateLibraryService');

  constructor(
    @InjectRepository(WhatsappTemplate)
    private readonly templates: Repository<WhatsappTemplate>,
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    @InjectRepository(Tenant)
    private readonly tenants: Repository<Tenant>,
    private readonly templateService: WhatsappTemplateService,
    private readonly config: ConfigService,
    private readonly audit: ActivityAuditService,
  ) {}

  /**
   * The catalog, each entry merged with the clinic's copy ON ONE WABA: the one
   * behind `accountId` (re-validated against the tenant), else the tenant's
   * default / only connected account. Meta approves a template per WABA, so a
   * clinic with numbers on two WABAs sees — and tracks — each WABA's copies
   * separately; one WABA's approval is never shown as the other's.
   */
  async list(
    tenantId: string,
    accountId?: string,
  ): Promise<LibraryEntryView[]> {
    const account = await this.targetAccount(tenantId, accountId);
    const adoptedRows = (
      await this.templates.find({
        where: { tenant: { id: tenantId }, library_key: Not(IsNull()) },
        relations: { whatsapp_account: true },
      })
    ).filter((r) => this.inScope(r, account));
    const byKey = new Map(adoptedRows.map((r) => [r.library_key as string, r]));

    // Names already taken ON THIS WABA by templates that are NOT library copies.
    const clashing = (
      await this.templates.find({
        where: {
          tenant: { id: tenantId },
          name: In(TEMPLATE_LIBRARY.map((d) => d.name)),
          library_key: IsNull(),
        },
        relations: { whatsapp_account: true },
      })
    ).filter((r) => this.inScope(r, account));
    const clashingNames = new Set(
      clashing.map((r) => `${r.name}|${r.language}`),
    );

    return TEMPLATE_LIBRARY.map((def) => {
      const row = byKey.get(def.key);
      return {
        key: def.key,
        family: def.family,
        version: def.version,
        group: def.group,
        title: def.title,
        description: def.description,
        occasion: def.occasion ?? null,
        header: def.header ?? null,
        name: def.name,
        language: def.language,
        proposed_category: def.proposedCategory,
        category_rationale: def.categoryRationale,
        purpose_key: def.purposeKey,
        body: def.body,
        body_examples: def.bodyExamples,
        footer: def.footer ?? null,
        buttons: def.buttons.map((b) => ({ type: b.type, text: b.text })),
        variables: this.variablesOf(def),
        adopted: row ? this.templateService.toView(row) : null,
        update_available: !!row && (row.library_version ?? 0) < def.version,
        name_conflict: !row && clashingNames.has(`${def.name}|${def.language}`),
      };
    });
  }

  /**
   * Copies a catalog entry into the clinic's templates as a DRAFT. Idempotent:
   * adopting again returns the existing copy untouched.
   */
  async adopt(
    tenantId: string,
    key: string,
    dto: AdoptLibraryTemplateDto,
    actorUserId?: string,
  ): Promise<{ template: WhatsappTemplateView; created: boolean }> {
    const def = this.requireDef(key);
    const account = await this.targetAccount(tenantId, dto.accountId);

    const existing = await this.findByKey(tenantId, key, account);
    if (existing)
      return {
        template: this.templateService.toView(existing),
        created: false,
      };

    // The unique key (tenant, WABA, name, language) also covers soft-deleted
    // rows. Another WABA's template of the same name is a different template.
    const sameName = (
      await this.templates.find({
        where: {
          tenant: { id: tenantId },
          waba_id: account?.waba_id ? account.waba_id : IsNull(),
          name: def.name,
          language: def.language,
        },
        withDeleted: true,
        relations: { whatsapp_account: true },
      })
    ).sort((a, b) => Number(!!a.deleted_at) - Number(!!b.deleted_at))[0];
    if (sameName && !sameName.deleted_at) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A template named "${def.name}" already exists. Rename or delete it to adopt this one.`,
        publicContext: { reason: 'NAME_CONFLICT', name: def.name },
      });
    }

    const values = await this.installValues(tenantId, account, dto);
    const row =
      sameName ?? this.templates.create({ tenant: { id: tenantId } as Tenant });
    this.applyDefinition(row, def, values);
    row.deleted_at = null as unknown as undefined;
    row.whatsapp_account = account
      ? ({ id: account.id } as WhatsappAccount)
      : undefined;
    // A local draft: no Meta id, no verdict. Never sendable. Its WABA is the
    // TARGET (the account's), which is what scopes it per WABA; Meta ownership
    // starts with `provider_template_id`, set by submit.
    row.provider_template_id = null as unknown as undefined;
    row.waba_id = (account?.waba_id ?? null) as unknown as undefined;
    row.rejected_reason = null as unknown as undefined;
    stampMetaClocks(row, null);
    row.status = WHATSAPP_TEMPLATE_STATUS.DRAFT;
    row.variable_mapping = { ...def.defaultMapping };

    let saved: WhatsappTemplate;
    try {
      saved = await this.templates.save(row);
    } catch (err) {
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        // Another request adopted the same entry between our check and our insert.
        const winner = await this.findByKey(tenantId, key, account);
        if (winner)
          return {
            template: this.templateService.toView(winner),
            created: false,
          };
      }
      throw err;
    }

    await this.audit.record({
      tenantId,
      action: WHATSAPP_TEMPLATE_AUDIT_ACTION.LIBRARY_ADOPTED,
      entityType: 'whatsapp_template',
      entityId: saved.id,
      entityLabel: saved.name,
      actorUserId,
      after: { libraryKey: key, version: def.version, status: saved.status },
    });
    this.logger.log(
      `Tenant ${tenantId} adopted library template "${key}" v${def.version} as a draft`,
    );

    return {
      template: await this.templateService.findOneView(tenantId, saved.id),
      created: true,
    };
  }

  /**
   * Re-copies the CURRENT catalog revision onto an adopted DRAFT.
   *
   * Explicit and limited on purpose: it replaces the draft's text, so it runs only
   * when the owner asks, and only while nothing has been submitted (a submitted
   * template is Meta's — to change it, edit and resubmit). Install-time values the
   * clinic already filled in (phone, offer link) are carried over, not asked for
   * again.
   */
  async applyUpdate(
    tenantId: string,
    key: string,
    actorUserId?: string,
    accountId?: string,
  ): Promise<WhatsappTemplateView> {
    const def = this.requireDef(key);
    const row = await this.findByKey(
      tenantId,
      key,
      await this.targetAccount(tenantId, accountId),
    );
    if (!row) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'This library template was not adopted.',
      });
    }
    if (
      row.status !== WHATSAPP_TEMPLATE_STATUS.DRAFT ||
      row.provider_template_id
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Only a draft that has not been submitted can take a library update. Edit and resubmit the template instead.',
        publicContext: { reason: 'NOT_A_DRAFT', templateStatus: row.status },
      });
    }
    if ((row.library_version ?? 0) >= def.version) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This template is already on the latest library version.',
        publicContext: { reason: 'ALREADY_CURRENT' },
      });
    }

    const previous = this.carriedValues(row);
    const account = row.whatsapp_account as WhatsappAccount | undefined;
    const values = await this.installValues(
      tenantId,
      account ?? null,
      previous,
    );
    const fromVersion = row.library_version ?? null;
    this.applyDefinition(row, def, values);
    // Keep what the clinic bound; add the catalog's defaults only for placeholders
    // that have no binding yet.
    row.variable_mapping = {
      ...def.defaultMapping,
      ...(row.variable_mapping ?? {}),
    };
    await this.templates.save(row);

    await this.audit.record({
      tenantId,
      action: WHATSAPP_TEMPLATE_AUDIT_ACTION.LIBRARY_UPDATED,
      entityType: 'whatsapp_template',
      entityId: row.id,
      entityLabel: row.name,
      actorUserId,
      before: { version: fromVersion },
      after: { libraryKey: key, version: def.version },
    });
    return this.templateService.findOneView(tenantId, row.id);
  }

  /**
   * Adopts several entries onto ONE account's WABA as local drafts — nothing is
   * sent to Meta. Safe to repeat: adoption is idempotent.
   *
   * Submitting many drafts to Meta is a background job
   * (`WhatsappTemplateBulkJobService`, audit R5): paced per WABA, resumable,
   * and its per-item results are stored as they happen. The controller routes
   * `submit: true` there; this method refuses it so no caller can fall back to
   * the old one-request-many-Meta-calls path.
   */
  async bulk(
    tenantId: string,
    dto: BulkLibraryTemplatesDto,
    actorUserId?: string,
  ): Promise<LibraryBulkResult> {
    if (dto.submit === true) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message:
          'Submitting several templates runs as a background job; use the bulk job endpoint.',
        publicContext: { reason: 'USE_BULK_JOB' },
      });
    }
    // Resolved once and pinned, so every entry lands on the same WABA even if
    // the tenant's default account changes while the batch runs.
    const account = await this.targetAccount(tenantId, dto.accountId);

    const items: LibraryBulkItem[] = [];
    for (const key of dto.keys) {
      try {
        const adopted = await this.adopt(
          tenantId,
          key,
          {
            accountId: account?.id,
            phoneNumber: dto.phoneNumber,
            offerUrl: dto.offerUrl,
          },
          actorUserId,
        );
        items.push({
          key,
          templateId: adopted.template.id,
          status: adopted.template.status,
          outcome: adopted.created ? 'adopted' : 'existing',
        });
      } catch (err) {
        items.push({ key, outcome: 'failed', error: this.errorOf(err) });
      }
    }

    this.logger.log(
      `Tenant ${tenantId} library bulk adopt on waba=${account?.waba_id ?? '-'}: ` +
        `${items.length} item(s), failed=${items.filter((i) => i.outcome === 'failed').length}`,
    );
    return {
      accountId: account?.id ?? null,
      wabaId: account?.waba_id ?? null,
      submitRequested: false,
      stoppedReason: null,
      items,
    };
  }

  // ───────────────────────────────── internals ───────────────────────────────── //

  private errorOf(err: unknown): NonNullable<LibraryBulkItem['error']> {
    return bulkItemError(err, (message) =>
      this.logger.warn(`Library bulk item failed unexpectedly: ${message}`),
    );
  }

  private requireDef(key: string): LibraryTemplateDef {
    const def = findLibraryTemplate(key);
    if (!def)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Unknown library template',
      });
    return def;
  }

  /** The clinic's live copy of a catalog entry on the account's WABA. */
  private async findByKey(
    tenantId: string,
    key: string,
    account: WhatsappAccount | null,
  ): Promise<WhatsappTemplate | null> {
    const rows = await this.templates.find({
      where: { tenant: { id: tenantId }, library_key: key },
      relations: { whatsapp_account: true },
    });
    const inScope = rows.filter((r) => this.inScope(r, account));
    // Prefer the row that carries the WABA outright over a legacy WABA-less draft.
    return (
      inScope.find((r) => !!r.waba_id) ??
      inScope.find((r) => !r.waba_id) ??
      null
    );
  }

  /**
   * Whether a row is the clinic's template on the account's WABA. A row with a
   * WABA belongs to that WABA only. A WABA-less row (a draft adopted before its
   * account had a WABA, or before drafts carried one) belongs to its own
   * account, or — with no account — to whichever account is being viewed.
   */
  private inScope(
    row: WhatsappTemplate,
    account: WhatsappAccount | null,
  ): boolean {
    if (row.waba_id)
      return !!account?.waba_id && row.waba_id === account.waba_id;
    const own = row.whatsapp_account?.id;
    return !own || !account || own === account.id;
  }

  private applyDefinition(
    row: WhatsappTemplate,
    def: LibraryTemplateDef,
    values: LibraryInstallValues,
  ): void {
    row.name = def.name;
    row.language = def.language;
    row.category = def.proposedCategory;
    row.components = {
      components: buildLibraryComponents(def, values),
      parameter_format: 'POSITIONAL',
    };
    row.library_key = def.key;
    row.library_version = def.version;
  }

  private variablesOf(def: LibraryTemplateDef): LibraryEntryView['variables'] {
    const components = buildLibraryComponents(def, {
      // Only placeholder names are read from these components, never the link.
      appUrl: APP_URL_TOKEN,
    });
    const placeholders = [
      ...orderedBodyParameters({ components }),
      ...urlButtonParameters({ components }).map((p) => p.key),
    ];
    return placeholders.map((p) => ({
      placeholder: p,
      source: def.defaultMapping[p] ?? null,
    }));
  }

  /**
   * The account a draft will be submitted under: the one named (re-validated
   * against the tenant), else the tenant's default / only usable one, else none
   * (the draft is still saved; submitting needs an account). Public for the
   * bulk job, which pins its WABA the same way.
   */
  async targetAccount(
    tenantId: string,
    accountId?: string,
  ): Promise<WhatsappAccount | null> {
    if (accountId) {
      const found = await this.accounts.findOne({
        where: {
          id: accountId,
          tenant: { id: tenantId },
          deleted_at: IsNull(),
        },
      });
      if (!found) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'WhatsApp account not found in this tenant',
        });
      }
      return found;
    }
    const usable = await this.accounts.find({
      where: {
        tenant: { id: tenantId },
        deleted_at: IsNull(),
        is_active: true,
        connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
      },
    });
    return (
      usable.find((a) => a.is_default) ??
      (usable.length === 1 ? usable[0] : null)
    );
  }

  private async installValues(
    tenantId: string,
    account: WhatsappAccount | null,
    given: { phoneNumber?: string; offerUrl?: string },
  ): Promise<LibraryInstallValues> {
    const tenant = await this.tenants.findOne({
      where: { id: tenantId },
      select: { id: true, contact_phone: true },
    });
    const appUrl = (
      this.config.get<string>('APP_URL') ??
      (
        this.config.get<string>('FRONTEND_ORIGIN') ?? 'http://localhost:3000'
      ).split(',')[0]
    )
      .trim()
      .replace(/\/+$/, '');
    return {
      appUrl,
      // Explicit input > the clinic's contact phone > its WhatsApp number.
      clinicPhone:
        normalizeE164(given.phoneNumber) ??
        normalizeE164(tenant?.contact_phone) ??
        normalizeE164(account?.display_phone_number),
      offerUrl: given.offerUrl,
    };
  }

  /** What the clinic already typed into the draft, so an update doesn't ask again. */
  private carriedValues(row: WhatsappTemplate): {
    phoneNumber?: string;
    offerUrl?: string;
  } {
    const list = (
      row.components as
        | { components?: Array<Record<string, unknown>> }
        | undefined
    )?.components;
    const buttons =
      (list?.find((c) => c.type === 'BUTTONS')?.buttons as
        | Array<Record<string, string>>
        | undefined) ?? [];
    return {
      phoneNumber: buttons.find((b) => b.type === 'PHONE_NUMBER')?.phone_number,
      // Only a STATIC link is the clinic's own; the app-action link is rebuilt.
      offerUrl: buttons.find(
        (b) => b.type === 'URL' && !/\{\{/.test(b.url ?? ''),
      )?.url,
    };
  }
}
