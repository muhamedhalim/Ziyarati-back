import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  ILike,
  IsNull,
  Repository,
} from 'typeorm';

import { Campaign } from '../../entities/Campaigns/Campaign';
import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import { CustomerSegment } from '../../entities/CRM/CustomerSegment';
import {
  AudiencePreview,
  CustomerSegmentService,
} from '../crm/customer-segment.service';
import { CampaignLifecycle } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { UsageService } from '../subscription-billing/usage.service';
import { USAGE_METRIC } from '../subscription-billing/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';

import { CreateCampaignDto } from './dto/create-campaign.dto';
import { UpdateCampaignDto } from './dto/update-campaign.dto';
import { CampaignQueryDto } from './dto/campaign-query.dto';
import { PreviewCampaignAudienceDto } from './dto/preview-campaign-audience.dto';
import { EDITABLE_LIFECYCLES, CAMPAIGN_CHANNEL } from './campaign.constants';
import { parsePlatformInstant } from '../scheduling/timezone.util';

/**
 * Campaign CRUD + archive + duplicate.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }`, every create
 * stamps it, and the referenced WhatsApp template is re-validated against the
 * tenant. The tenant always comes from the authenticated principal.
 *
 * Archive vs delete (schema has only a plain `deleted_at` column + a status enum
 * WITHOUT an ARCHIVED value): archive = soft-hide via `deleted_at`; delete =
 * hard delete (CASCADE removes recipients).
 */
@Injectable()
export class CampaignService {
  constructor(
    @InjectRepository(Campaign)
    private readonly campaigns: Repository<Campaign>,
    @InjectRepository(WhatsappTemplate)
    private readonly templates: Repository<WhatsappTemplate>,
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    @InjectRepository(CustomerSegment)
    private readonly segments: Repository<CustomerSegment>,
    private readonly usage: UsageService,
    private readonly dataSource: DataSource,
    private readonly subscriptions: SubscriptionService,
    private readonly audiences: CustomerSegmentService,
  ) {}

  async create(
    tenantId: string,
    userId: string,
    dto: CreateCampaignDto,
  ): Promise<Campaign> {
    // FND-031: also enforced at the route level (SubscriptionAccessGuard, for
    // the HTTP path) — repeated here so a QUEUED/worker-triggered call into
    // this same seam is covered too (background paths never go through a guard).
    await this.subscriptions.assertBillableActionAllowed(tenantId);
    if (dto.templateId) await this.assertTemplate(tenantId, dto.templateId);
    if (dto.whatsappAccountId)
      await this.assertAccount(tenantId, dto.whatsappAccountId);
    if (dto.segmentId) await this.assertSegment(tenantId, dto.segmentId);
    const tagIds = uniqueIds(dto.audienceTagIds);
    await this.audiences.assertTagsBelongToTenant(tenantId, tagIds);

    // FND-034: the quota check-and-increment runs INSIDE the same transaction
    // as the campaign insert, atomically (see UsageService.incrementIfWithinLimit)
    // — a rollback (any failure below) undoes the increment too, and a second
    // concurrent request blocks on the usage row's lock until this one commits.
    const saved = await this.dataSource.transaction(async (manager) => {
      await this.admitCampaign(tenantId, manager);

      const campaign = manager.getRepository(Campaign).create({
        tenant: { id: tenantId } as Tenant,
        type: dto.type,
        name: dto.name,
        template: dto.templateId
          ? ({ id: dto.templateId } as WhatsappTemplate)
          : undefined,
        whatsapp_account: dto.whatsappAccountId
          ? ({ id: dto.whatsappAccountId } as WhatsappAccount)
          : undefined,
        lifecycle: CampaignLifecycle.DRAFT,
        segment: dto.segment,
        audience_segment: dto.segmentId
          ? ({ id: dto.segmentId } as CustomerSegment)
          : undefined,
        audience_tag_ids: tagIds,
        audience_tag_match: dto.audienceTagMatch ?? 'ANY',
        channel: dto.channel ?? CAMPAIGN_CHANNEL.WHATSAPP,
        email_subject: dto.email_subject,
        email_body: dto.email_body,
        scheduled_at: dto.scheduledAt
          ? parsePlatformInstant(dto.scheduledAt)
          : undefined,
        throttle_per_minute: dto.throttlePerMinute ?? 30,
        daily_cap: dto.dailyCap,
        monthly_cap: dto.monthlyCap,
        created_by: { id: userId } as User,
      });
      return manager.getRepository(Campaign).save(campaign);
    });
    return this.findOne(tenantId, saved.id);
  }

  async findAll(tenantId: string, query: CampaignQueryDto) {
    const where: FindOptionsWhere<Campaign> = { tenant: { id: tenantId } };
    if (query.includeArchived !== 'true') where.deleted_at = IsNull();
    if (query.lifecycle) where.lifecycle = query.lifecycle;
    if (query.type) where.type = query.type;
    if (query.search) where.name = ILike(`%${query.search}%`);

    const sortBy = query.sortBy ?? 'created_at';
    const sortOrder = query.sortOrder ?? 'DESC';

    const [data, total] = await this.campaigns.findAndCount({
      where,
      relations: { template: true },
      order: { [sortBy]: sortOrder },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    return { data, total, page: query.page, limit: query.limit };
  }

  async findOne(tenantId: string, id: string): Promise<Campaign> {
    const campaign = await this.campaigns.findOne({
      where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
      relations: { template: true, created_by: true, audience_segment: true },
    });
    if (!campaign) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Campaign not found',
      });
    }
    return campaign;
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateCampaignDto,
  ): Promise<Campaign> {
    const campaign = await this.findOne(tenantId, id);
    if (!EDITABLE_LIFECYCLES.includes(campaign.lifecycle)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A campaign in lifecycle "${campaign.lifecycle}" cannot be edited`,
      });
    }

    if (dto.templateId !== undefined) {
      if (dto.templateId) {
        await this.assertTemplate(tenantId, dto.templateId);
        campaign.template = { id: dto.templateId } as WhatsappTemplate;
      } else {
        campaign.template = undefined;
      }
    }
    if (dto.type !== undefined) campaign.type = dto.type;
    if (dto.name !== undefined) campaign.name = dto.name;
    if (dto.segment !== undefined) campaign.segment = dto.segment;
    if (dto.segmentId !== undefined) {
      if (dto.segmentId) {
        await this.assertSegment(tenantId, dto.segmentId);
        campaign.audience_segment = { id: dto.segmentId } as CustomerSegment;
      } else {
        campaign.audience_segment = undefined;
      }
    }
    if (dto.audienceTagIds !== undefined) {
      // `[]` clears the filter. Re-validated on every write: a client may only
      // ever SAVE tags of its own tenant.
      const tagIds = uniqueIds(dto.audienceTagIds);
      await this.audiences.assertTagsBelongToTenant(tenantId, tagIds);
      campaign.audience_tag_ids = tagIds;
    }
    if (dto.audienceTagMatch !== undefined)
      campaign.audience_tag_match = dto.audienceTagMatch;
    if (dto.channel !== undefined) campaign.channel = dto.channel;
    if (dto.email_subject !== undefined)
      campaign.email_subject = dto.email_subject;
    if (dto.email_body !== undefined) campaign.email_body = dto.email_body;
    if (dto.scheduledAt !== undefined) {
      campaign.scheduled_at = dto.scheduledAt
        ? parsePlatformInstant(dto.scheduledAt)
        : undefined;
    }
    if (dto.throttlePerMinute !== undefined)
      campaign.throttle_per_minute = dto.throttlePerMinute;
    if (dto.dailyCap !== undefined) campaign.daily_cap = dto.dailyCap;
    if (dto.monthlyCap !== undefined) campaign.monthly_cap = dto.monthlyCap;

    await this.campaigns.save(campaign);
    return this.findOne(tenantId, id);
  }

  /**
   * Counts and a page of the audience a campaign would have — computed here
   * from the database, never from anything the client reports. Needs no saved
   * campaign, so the form can show it before create / while editing.
   */
  previewAudience(
    tenantId: string,
    dto: PreviewCampaignAudienceDto,
  ): Promise<AudiencePreview> {
    return this.audiences.previewAudience(
      tenantId,
      {
        segmentId: dto.segmentId ?? null,
        tagIds: uniqueIds(dto.audienceTagIds),
        tagMatch: dto.audienceTagMatch ?? 'ANY',
      },
      dto.page,
      dto.limit,
    );
  }

  /** Hard delete. CASCADE removes recipients. Use archive to keep history. */
  /**
   * Hard-delete is for drafts only. A DRAFT has never been launched (no
   * lifecycle transition returns to DRAFT), so it has no runs or delivery
   * history. Any other lifecycle keeps its history: use archive instead.
   * Deleting does not give back the campaign's monthly-quota unit.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    const campaign = await this.findOne(tenantId, id);
    if (campaign.lifecycle !== CampaignLifecycle.DRAFT) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A campaign in lifecycle "${campaign.lifecycle}" cannot be deleted; archive it instead`,
      });
    }
    await this.campaigns.delete({ id: campaign.id, tenant: { id: tenantId } });
  }

  /** Soft-archive: set `deleted_at` + lifecycle ARCHIVED so it is hidden but retained. */
  async archive(tenantId: string, id: string): Promise<Campaign> {
    const campaign = await this.findOne(tenantId, id);
    campaign.deleted_at = new Date();
    campaign.lifecycle = CampaignLifecycle.ARCHIVED;
    return this.campaigns.save(campaign);
  }

  /** Clones a campaign's configuration into a new DRAFT (recipients are NOT copied). */
  async duplicate(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<Campaign> {
    const source = await this.findOne(tenantId, id);
    // SUB-08: a copy is a new campaign and counts against the monthly cap exactly
    // like `create` — same atomic admission, same transaction as the insert.
    await this.subscriptions.assertBillableActionAllowed(tenantId);
    const saved = await this.dataSource.transaction(async (manager) => {
      await this.admitCampaign(tenantId, manager);
      return manager
        .getRepository(Campaign)
        .save(this.cloneOf(tenantId, userId, source));
    });
    return this.findOne(tenantId, saved.id);
  }

  /** Atomic quota admission for one new campaign (FND-034); throws 422 at the cap. */
  private async admitCampaign(
    tenantId: string,
    manager: EntityManager,
  ): Promise<void> {
    const admission = await this.usage.incrementIfWithinLimit(
      tenantId,
      USAGE_METRIC.CAMPAIGNS,
      1,
      manager,
    );
    if (!admission.applied) {
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
        message: `Usage limit reached for ${USAGE_METRIC.CAMPAIGNS} (${admission.used}/${admission.limit})`,
        publicContext: {
          metric: USAGE_METRIC.CAMPAIGNS,
          used: admission.used,
          limit: admission.limit,
          requested: 1,
        },
      });
    }
  }

  private cloneOf(
    tenantId: string,
    userId: string,
    source: Campaign,
  ): Campaign {
    return this.campaigns.create({
      tenant: { id: tenantId } as Tenant,
      type: source.type,
      name: `${source.name} (Copy)`,
      template: source.template
        ? ({ id: source.template.id } as WhatsappTemplate)
        : undefined,
      lifecycle: CampaignLifecycle.DRAFT,
      segment: source.segment,
      audience_segment: source.audience_segment,
      audience_tag_ids: [...(source.audience_tag_ids ?? [])],
      audience_tag_match: source.audience_tag_match ?? 'ANY',
      channel: source.channel,
      email_subject: source.email_subject,
      email_body: source.email_body,
      scheduled_at: undefined,
      throttle_per_minute: source.throttle_per_minute,
      daily_cap: source.daily_cap,
      monthly_cap: source.monthly_cap,
      created_by: { id: userId } as User,
    });
  }

  private async assertTemplate(
    tenantId: string,
    templateId: string,
  ): Promise<void> {
    const ok = await this.templates.exists({
      where: { id: templateId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'WhatsApp template not found in this tenant',
      });
    }
  }

  /**
   * Tenant-scoped existence check for the sending number. Whether the account
   * is actually usable, and whether its WABA matches the template's, is decided
   * at LAUNCH (CampaignExecutionService.assertSendable) — a draft may legitimately
   * name a number that is not connected yet.
   */
  private async assertAccount(
    tenantId: string,
    accountId: string,
  ): Promise<void> {
    const ok = await this.accounts.exists({
      where: { id: accountId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'WhatsApp account not found in this tenant',
      });
    }
  }

  /** T124 — the segment must belong to the same tenant as the campaign. */
  private async assertSegment(
    tenantId: string,
    segmentId: string,
  ): Promise<void> {
    const ok = await this.segments.exists({
      where: { id: segmentId, tenant: { id: tenantId }, deleted_at: IsNull() },
    });
    if (!ok) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Segment not found in this tenant',
      });
    }
  }
}

/** De-duplicated copy — a repeated id must neither count twice in AND nor bloat the filter. */
function uniqueIds(ids: readonly string[] | undefined): string[] {
  return [...new Set(ids ?? [])];
}
