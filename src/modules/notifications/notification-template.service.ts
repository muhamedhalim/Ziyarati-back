import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, ILike, Not, Repository } from 'typeorm';

import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';
import { NotificationRule } from '../../entities/Notifications/NotificationRule';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { unsupportedTemplateShape } from '../whatsapp/template-variables.util';
import { unboundPlaceholders } from '../whatsapp/template-readiness';
import { WHATSAPP_TEMPLATE_STATUS } from '../whatsapp/whatsapp.constants';

import { CreateNotificationTemplateDto } from './dto/create-notification-template.dto';
import { UpdateNotificationTemplateDto } from './dto/update-notification-template.dto';
import { NotificationTemplateFilterDto } from './dto/notification-template-filter.dto';
import {
  NOTIFICATION_STATUS,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from './notification.constants';
import {
  assertTriggerCanCarryLinks,
  LinkVariable,
  linksInText,
  linksInWhatsappTemplate,
  REVIEW_REQUEST_TRIGGER,
} from './notification-link-policy';

/**
 * Reusable notification templates.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }` and every
 * create stamps it. The tenant always comes from the authenticated principal.
 */
@Injectable()
export class NotificationTemplateService {
  constructor(
    @InjectRepository(NotificationTemplate)
    private readonly templates: Repository<NotificationTemplate>,
    @InjectRepository(NotificationRule)
    private readonly rules: Repository<NotificationRule>,
    @InjectRepository(ScheduledNotification)
    private readonly scheduled: Repository<ScheduledNotification>,
    private readonly whatsappTemplates: WhatsappTemplateService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async create(
    tenantId: string,
    dto: CreateNotificationTemplateDto,
  ): Promise<NotificationTemplate> {
    const providerTemplateId = dto.providerTemplateId
      ? await this.assertWhatsappTemplate(tenantId, dto.providerTemplateId)
      : undefined;
    const providerTemplateIdAr = dto.providerTemplateIdAr
      ? await this.assertWhatsappTemplate(
          tenantId,
          dto.providerTemplateIdAr,
          'ar',
        )
      : undefined;

    const template = this.templates.create({
      tenant: { id: tenantId } as Tenant,
      name: dto.name,
      type: dto.type,
      channel: dto.channel,
      content_ar: dto.contentAr,
      content_en: dto.contentEn,
      is_active: dto.isActive ?? true,
      provider_template_id: providerTemplateId,
      provider_template_id_ar: providerTemplateIdAr,
    });
    await this.assertReviewTemplateSendable(tenantId, template);
    return this.templates.save(template);
  }

  /**
   * WhatsApp journey audit, gap 7 — the post-visit review request goes to
   * every patient, but while `WHATSAPP_ENFORCE_MARKETING_OPT_IN` is on the send
   * seam (WhatsappExecutionService) refuses a MARKETING-category template for
   * anyone without marketing consent, i.e. most patients. So a MARKETING
   * WhatsApp template cannot be made the review-request template: refused here,
   * when the clinic links it, rather than failing visit after visit. A
   * UTILITY template (e.g. the library's `visit_feedback_request`) reaches
   * everyone. A template Meta reclassifies AFTER linking is flagged in Settings.
   */
  private async assertReviewTemplateSendable(
    tenantId: string,
    template: Pick<
      NotificationTemplate,
      | 'type'
      | 'content_ar'
      | 'content_en'
      | 'provider_template_id'
      | 'provider_template_id_ar'
    >,
  ): Promise<void> {
    if (template.type !== REVIEW_REQUEST_TEMPLATE_TYPE) return;
    // Gap 9: the review request has no rule, so the rule-side link check never
    // saw it — a cancel / reschedule link in it would block every send
    // (LINK_UNAVAILABLE). Its review link is what it is for, and is allowed.
    assertTriggerCanCarryLinks(
      REVIEW_REQUEST_TRIGGER,
      await this.linksUsedBy(tenantId, template),
    );
    if (!this.marketingConsentEnforced()) return;
    for (const waId of [
      template.provider_template_id,
      template.provider_template_id_ar,
    ]) {
      if (!waId) continue;
      const wa = await this.whatsappTemplates.findOne(tenantId, waId);
      if (String(wa.category ?? '').toUpperCase() === 'MARKETING') {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            `WhatsApp template "${wa.name}" is a Marketing template, so patients who have not ` +
            'agreed to marketing messages would never receive the review request. ' +
            'Use a Utility template for review requests.',
          publicContext: { reason: 'REVIEW_TEMPLATE_MARKETING' },
        });
      }
    }
  }

  /** Same flag and default as WhatsappExecutionService's consent check. */
  private marketingConsentEnforced(): boolean {
    const raw = this.config?.get<string>('WHATSAPP_ENFORCE_MARKETING_OPT_IN');
    if (raw === undefined || raw === null || raw === '') return true;
    return String(raw).toLowerCase() !== 'false';
  }

  /** Throws unless the WhatsApp template can be linked (approved, sendable, every placeholder bound). */
  assertLinkable(
    template: Parameters<NotificationTemplateService['assertReadyToLink']>[0],
  ): void {
    this.assertReadyToLink(template);
  }

  /**
   * T157 gap-closure: `provider_template_id`/`provider_template_id_ar` name a
   * `WhatsappTemplate` (its own local UUID, not Meta's id — see that
   * entity's field of the same name). Re-validates tenant ownership
   * (mirrors NotificationRuleService.assertTemplate's pattern) and, for the
   * Arabic-variant column, that the linked template's own `language` field
   * (FR-H015: "using the existing template language field") is actually
   * Arabic — otherwise the locale-based selection in
   * NotificationDispatchService would silently send the wrong language.
   */
  private async assertWhatsappTemplate(
    tenantId: string,
    id: string,
    expectLanguagePrefix?: string,
    /** Already linked and unchanged: not re-judged (an unrelated edit must not fail on today's status). */
    alreadyLinked = false,
  ): Promise<string> {
    const template = await this.whatsappTemplates.findOne(tenantId, id);
    if (
      expectLanguagePrefix &&
      !template.language?.toLowerCase().startsWith(expectLanguagePrefix)
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `WhatsApp template "${template.name}" is not a "${expectLanguagePrefix}" language variant (its language is "${template.language}")`,
      });
    }
    if (!alreadyLinked) this.assertReadyToLink(template);
    return id;
  }

  /**
   * A notification may only point at a template it can actually send — the
   * link is the clinic's explicit decision that "this event uses this
   * template", so it must be a real one:
   *   - APPROVED by Meta (a pending/rejected/paused template fails every send);
   *   - sendable by this platform (no header/button parameters we cannot fill);
   *   - every placeholder bound to a trusted data source — otherwise the
   *     pipeline has nothing to put in `{{n}}` and every send would fall back
   *     to email with no one having chosen that.
   */
  private assertReadyToLink(template: {
    name: string;
    status: string;
    components?: unknown;
    variable_mapping?: Record<string, string> | null;
  }): void {
    if (template.status !== WHATSAPP_TEMPLATE_STATUS.APPROVED) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `WhatsApp template "${template.name}" cannot be used yet: it is "${template.status}", not approved by Meta.`,
        publicContext: {
          reason: 'TEMPLATE_NOT_APPROVED',
          templateStatus: template.status,
        },
      });
    }
    const unsupported = unsupportedTemplateShape(template.components);
    if (unsupported) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `WhatsApp template "${template.name}" ${unsupported}.`,
        publicContext: { reason: 'UNSUPPORTED_TEMPLATE_SHAPE' },
      });
    }
    // Body placeholders AND a dynamic link button's parameter (`button_<i>`).
    const unbound = unboundPlaceholders(template);
    if (unbound.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          `WhatsApp template "${template.name}" has placeholder(s) ` +
          `${unbound.map((n) => `{{${n}}}`).join(', ')} with no data source. ` +
          'Choose what fills each one on the Templates tab first.',
        publicContext: {
          reason: 'UNBOUND_PLACEHOLDERS',
          placeholders: unbound,
        },
      });
    }
  }

  async findAll(tenantId: string, filter: NotificationTemplateFilterDto) {
    const where: FindOptionsWhere<NotificationTemplate> = {
      tenant: { id: tenantId },
    };
    if (filter.search) where.name = ILike(`%${filter.search}%`);
    if (filter.type) where.type = filter.type;
    if (filter.channel) where.channel = filter.channel;
    if (filter.isActive !== undefined)
      where.is_active = filter.isActive === 'true';

    const [data, total] = await this.templates.findAndCount({
      where,
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return { data, total, page: filter.page, limit: filter.limit };
  }

  async findOne(tenantId: string, id: string): Promise<NotificationTemplate> {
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

  async update(
    tenantId: string,
    id: string,
    dto: UpdateNotificationTemplateDto,
  ): Promise<NotificationTemplate> {
    const template = await this.findOne(tenantId, id);
    const before = {
      type: template.type,
      en: template.provider_template_id,
      ar: template.provider_template_id_ar,
      textEn: template.content_en,
      textAr: template.content_ar,
    };
    if (dto.name !== undefined) template.name = dto.name;
    if (dto.type !== undefined) template.type = dto.type;
    if (dto.channel !== undefined) template.channel = dto.channel;
    if (dto.contentAr !== undefined) template.content_ar = dto.contentAr;
    if (dto.contentEn !== undefined) template.content_en = dto.contentEn;
    if (dto.isActive !== undefined) template.is_active = dto.isActive;
    if (dto.providerTemplateId !== undefined) {
      template.provider_template_id = dto.providerTemplateId
        ? await this.assertWhatsappTemplate(
            tenantId,
            dto.providerTemplateId,
            undefined,
            dto.providerTemplateId === template.provider_template_id,
          )
        : // `null`, not `undefined`: TypeORM's save() skips an undefined
          // property, so "None" used to leave the old link in place.
          null;
    }
    if (dto.providerTemplateIdAr !== undefined) {
      template.provider_template_id_ar = dto.providerTemplateIdAr
        ? await this.assertWhatsappTemplate(
            tenantId,
            dto.providerTemplateIdAr,
            'ar',
            dto.providerTemplateIdAr === template.provider_template_id_ar,
          )
        : null;
    }
    // Gaps 7 and 9: judged when this edit makes it the review request or
    // changes what it sends — not on an unrelated edit (a rename must not fail
    // because Meta reclassified an already-linked template; Settings flags that).
    if (
      template.type !== before.type ||
      template.provider_template_id !== before.en ||
      template.provider_template_id_ar !== before.ar ||
      template.content_en !== before.textEn ||
      template.content_ar !== before.textAr
    ) {
      await this.assertReviewTemplateSendable(tenantId, template);
    }
    // A template already used by rules must stay sendable by every one of them:
    // a cancel / reschedule link added to the message of a rule whose trigger
    // cannot carry one is refused here, not silently blocked at send time.
    const links = await this.linksUsedBy(tenantId, template);
    if (links.size > 0) {
      const users = await this.rules.find({
        where: { template: { id }, tenant: { id: tenantId } },
        select: { id: true, trigger_event: true },
      });
      for (const rule of users)
        assertTriggerCanCarryLinks(rule.trigger_event, links);
    }
    return this.templates.save(template);
  }

  /**
   * The cancel / reschedule links a message template asks for: placeholders in
   * its email text plus link-bound placeholders of the WhatsApp templates it
   * sends. A WhatsApp template that can no longer be read adds nothing (the
   * send path re-checks it anyway).
   */
  async linksUsedBy(
    tenantId: string,
    template: Pick<
      NotificationTemplate,
      | 'content_ar'
      | 'content_en'
      | 'provider_template_id'
      | 'provider_template_id_ar'
    >,
  ): Promise<Set<LinkVariable>> {
    const out = new Set<LinkVariable>([
      ...linksInText(template.content_en),
      ...linksInText(template.content_ar),
    ]);
    for (const waId of [
      template.provider_template_id,
      template.provider_template_id_ar,
    ]) {
      if (!waId) continue;
      try {
        const wa = await this.whatsappTemplates.findOne(tenantId, waId);
        for (const l of linksInWhatsappTemplate(wa)) out.add(l);
      } catch {
        /* gone or not readable — nothing to add */
      }
    }
    return out;
  }

  /** Refuses linking `templateId` to a rule whose trigger cannot carry its links. */
  async assertTriggerCanCarry(
    tenantId: string,
    trigger: string,
    templateId: string,
  ): Promise<void> {
    const template = await this.templates.findOne({
      where: { id: templateId, tenant: { id: tenantId } },
    });
    if (!template) return; // the caller reports "not found" itself
    assertTriggerCanCarryLinks(
      trigger,
      await this.linksUsedBy(tenantId, template),
    );
  }

  async setActive(
    tenantId: string,
    id: string,
    active: boolean,
  ): Promise<NotificationTemplate> {
    const template = await this.findOne(tenantId, id);
    template.is_active = active;
    return this.templates.save(template);
  }

  /** Hard delete (no soft-delete column). Blocked if still referenced. */
  async remove(tenantId: string, id: string): Promise<void> {
    await this.findOne(tenantId, id);

    const ruleRefs = await this.rules.count({
      where: { template: { id }, tenant: { id: tenantId } },
    });
    const scheduledRefs = await this.scheduled.count({
      where: {
        template: { id },
        tenant: { id: tenantId },
        status: Not(NOTIFICATION_STATUS.CANCELLED),
      },
    });
    if (ruleRefs > 0 || scheduledRefs > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'Template is in use by rules or pending notifications and cannot be deleted',
        publicContext: { ruleRefs, scheduledRefs },
      });
    }

    await this.templates.delete({ id });
  }
}
