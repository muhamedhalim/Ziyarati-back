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

import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { seedServiceCategoryDirectoryBestEffort } from '../services/service-category-directory.seeder';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { TenantApprovalEvent } from '../../entities/SaaS-Core/TenantApprovalEvent';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { TenantApprovalStatus } from '../../entities/enums';

import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdateTenantDto } from './dto/update-tenant.dto';
import { ListTenantsQueryDto } from './dto/list-tenants.query.dto';
import { UpdateTenantSettingsDto } from './dto/update-tenant-settings.dto';
import { AppError, ErrorCode, isUniqueViolation } from '../../common/errors';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { TenantTrialService } from '../subscription-billing/tenant-trial.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { User } from '../../entities/Auth&RBAC/User';
import { RefreshToken } from '../../entities/Auth&RBAC/RefreshToken';
import { PasswordReset } from '../../entities/Auth&RBAC/PasswordReset';
import { ROLE } from '../../rbac/rbac.constants';
import { NotificationRule } from '../../entities/Notifications/NotificationRule';
import {
  isNear24hReminder,
  RULE_KEY,
} from '../notifications/rule-library/rule-library.catalog';
import {
  LEGAL_IDENTITY_CONFLICT,
  legalIdentityConflicts,
  loadCurrentTaxIdentity,
} from '../payments/legal-identity';
import {
  DEFAULT_TENANT_CURRENCY,
  DEFAULT_TENANT_TIMEZONE,
} from './tenant-locale.defaults';

/** `REMINDER_TRIGGER_EVENT` (reminder-scheduler.service), kept literal here so
 *  the tenant module does not import the notification service graph. */
const REMINDER_TRIGGER_EVENT = 'appointment.reminder';

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Aggregate-root service for the Tenant (clinic). Owns the tenant profile, its
 * settings (1:1), and the approval lifecycle (with an audit event per action).
 *
 * Tenant isolation is enforced by the CALLERS (controllers): platform endpoints
 * are restricted to super-admins; self-service endpoints always pass the
 * principal's own tenantId. This service never trusts a tenant id from a body.
 */
@Injectable()
export class TenantService {
  constructor(
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(TenantSetting)
    private readonly settings: Repository<TenantSetting>,
    @InjectRepository(TenantApprovalEvent)
    private readonly approvalEvents: Repository<TenantApprovalEvent>,
    private readonly dataSource: DataSource,
    private readonly access: AccessControlService,
    private readonly activityAudit: ActivityAuditService,
    private readonly tenantTrial: TenantTrialService,
  ) {}

  // ----------------------------------------------------------------------- //
  // CRUD
  // ----------------------------------------------------------------------- //

  /**
   * Platform-admin tenant provisioning. Creates the tenant + a default settings
   * row atomically. (Self-service onboarding uses /auth/register-owner.)
   */
  async create(dto: CreateTenantDto, actorId: string): Promise<Tenant> {
    await this.assertSlugAvailable(dto.slug);
    await this.assertContactEmailAvailable(dto.contactEmail);

    return this.dataSource.transaction((manager) =>
      this.createInTransaction(manager, dto, actorId),
    );
  }

  /**
   * The inserts behind {@link create}, on the CALLER's transaction so a caller
   * (the platform clinic import) can add the owner account and the sales
   * assignment to the same unit of work. No uniqueness pre-check here: the
   * caller owns that, and the unique indexes remain the real guard.
   */
  async createInTransaction(
    manager: EntityManager,
    dto: CreateTenantDto,
    actorId: string,
  ): Promise<Tenant> {
    const tenant = await manager.save(
      manager.create(Tenant, {
        name: dto.name,
        slug: dto.slug,
        commercial_registration_number: dto.commercialRegistrationNumber,
        contact_email: dto.contactEmail,
        contact_phone: dto.contactPhone,
        legal_name: dto.legalName,
        logo_url: dto.logoUrl,
        country_id: dto.countryId,
        // GAP-06: KSA defaults when the caller chose nothing.
        default_currency: dto.defaultCurrency ?? DEFAULT_TENANT_CURRENCY,
        default_timezone: dto.defaultTimezone ?? DEFAULT_TENANT_TIMEZONE,
      }),
    );

    await manager.save(manager.create(TenantSetting, { tenant }));
    // Starter service categories (clinic specialty directory) — best-effort,
    // inside a savepoint, so provisioning never fails because of it.
    await seedServiceCategoryDirectoryBestEffort(manager, tenant.id);
    await manager.save(
      manager.create(TenantApprovalEvent, {
        tenant,
        action: 'CREATED',
        acted_by: actorId,
      }),
    );
    return tenant;
  }

  /** Platform-admin listing with status filter, search and pagination. */
  async findAll(query: ListTenantsQueryDto): Promise<Paginated<Tenant>> {
    const base: FindOptionsWhere<Tenant> = query.status
      ? { approval_status: query.status }
      : {};
    const where: FindOptionsWhere<Tenant>[] = [];

    if (query.search) {
      where.push({ ...base, name: ILike(`%${query.search}%`) });
      where.push({ ...base, slug: ILike(`%${query.search}%`) });
    }

    const [data, total] = await this.tenants.findAndCount({
      where: where.length ? where : base,
      order: { created_at: 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * Loads a tenant by id or throws. Plain-column `where`, no relations — the
   * `settings` sub-object was previously joined here but T028's consumer
   * analysis found nothing reads it, so it was dropped (2 round trips → 1;
   * spec R-09, contracts §3.1). Callers that need settings use
   * {@link getSettings}.
   */
  async findById(id: string): Promise<Tenant> {
    const tenant = await this.tenants.findOne({ where: { id } });
    if (!tenant) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND);
    }
    return tenant;
  }

  /**
   * Updates the clinic profile. The clinic contact email is also the owner's
   * LOGIN identifier (registration stores the same address in both
   * `tenants.contact_email` and `users.email`), so a change here is applied to
   * both in ONE transaction; otherwise the form says "saved" while login keeps
   * accepting only the old address.
   *
   * Policy:
   *  - the address is canonicalised (trim + lower-case), like login does;
   *  - the account that is re-keyed is the clinic owner whose login email
   *    equals the OLD contact email (case-insensitive). A clinic whose contact
   *    email was never its login keeps that separation;
   *  - the new address must be free in `tenants.contact_email` AND `users.email`
   *    (case-insensitive); the unique indexes stay the final guard;
   *  - the OLD address stops working for login (replaced, not aliased);
   *  - after commit all refresh-token families of that user are revoked, and
   *    unused password-setup links (mailed to the old address) are burned in
   *    the transaction. The principal cache drops the user via the User
   *    subscriber on the committed update.
   */
  async updateProfile(
    id: string,
    dto: UpdateTenantDto,
    actorUserId?: string,
  ): Promise<Tenant> {
    const tenant = await this.findById(id);

    const oldEmail = tenant.contact_email ?? null;
    const newEmail = dto.contactEmail?.trim().toLowerCase();
    const emailChanged =
      !!newEmail && newEmail !== (oldEmail ?? '').trim().toLowerCase();

    if (emailChanged) {
      await this.assertContactEmailAvailable(newEmail, tenant.id);
    }
    await this.assertLegalIdentityMatchesTaxProfile(tenant, dto);

    Object.assign(tenant, {
      name: dto.name ?? tenant.name,
      legal_name: this.optionalText(dto.legalName, tenant.legal_name),
      // logo_url is NOT writable here: the logo is managed only through
      // TenantLogoService (PUT/DELETE /tenants/me/logo), so a profile PATCH can
      // never point it at another tenant's key or orphan the stored object.
      contact_email: emailChanged ? newEmail : tenant.contact_email,
      contact_phone: this.optionalText(dto.contactPhone, tenant.contact_phone),
      country_id: dto.countryId ?? tenant.country_id,
      default_currency: dto.defaultCurrency ?? tenant.default_currency,
      default_timezone: dto.defaultTimezone ?? tenant.default_timezone,
      commercial_registration_number:
        dto.commercialRegistrationNumber || // blank = unchanged (legacy values stay)
        tenant.commercial_registration_number,
    });

    if (!emailChanged) {
      return this.tenants.save(tenant);
    }

    let rekeyedUserId: string | null = null;
    const saved = await this.dataSource
      .transaction(async (manager) => {
        const result = await manager.save(tenant);
        rekeyedUserId = await this.syncOwnerLoginEmail(
          manager,
          tenant.id,
          oldEmail,
          newEmail,
        );
        return result;
      })
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) {
          throw new AppError(ErrorCode.CONFLICT, {
            message: 'This email is already registered to another account',
            cause: err,
          });
        }
        throw err;
      });

    if (rekeyedUserId) {
      // After commit: the owner signs in again with the new address.
      await this.dataSource
        .getRepository(RefreshToken)
        .update(
          { user: { id: rekeyedUserId }, revoked_at: IsNull() },
          { revoked_at: new Date() },
        );
    }
    await this.activityAudit.record({
      tenantId: tenant.id,
      actorUserId,
      action: 'tenant.contact_email_changed',
      entityType: 'tenants',
      entityId: tenant.id,
      before: { email: oldEmail, loginUserUpdated: rekeyedUserId !== null },
      after: { email: newEmail, loginUserUpdated: rekeyedUserId !== null },
    });
    return saved;
  }

  /**
   * Settings audit T-09: the Tax Profile owns the clinic's legal identity. A
   * Profile save that CHANGES the legal name or CR number to a value the Tax
   * Profile contradicts is refused (422 LEGAL_IDENTITY_CONFLICT, naming the
   * fields) — neither side is overwritten or synchronised. A value the save
   * leaves untouched is not re-judged, so an unrelated edit (phone, email)
   * never fails on data that predates this rule.
   */
  private async assertLegalIdentityMatchesTaxProfile(
    tenant: Tenant,
    dto: UpdateTenantDto,
  ): Promise<void> {
    const nextLegalName = this.optionalText(dto.legalName, tenant.legal_name);
    const nextCr =
      dto.commercialRegistrationNumber || tenant.commercial_registration_number;
    const submitted = {
      legalName:
        nextLegalName !== tenant.legal_name ? nextLegalName : undefined,
      commercialRegistrationNumber:
        nextCr !== tenant.commercial_registration_number ? nextCr : undefined,
    };
    if (
      submitted.legalName === undefined &&
      submitted.commercialRegistrationNumber === undefined
    ) {
      return;
    }
    const tax = await loadCurrentTaxIdentity(
      this.dataSource.manager,
      tenant.id,
    );
    const fields = legalIdentityConflicts(submitted, tax);
    if (fields.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'The legal name or commercial registration number differs from the registered Tax Profile; correct it in the Tax Profile first',
        publicContext: { reason: LEGAL_IDENTITY_CONFLICT, fields },
      });
    }
  }

  /**
   * Re-keys the owner login that matched the old contact email on the caller's
   * transaction. Returns that user's id, or null when no login matched.
   */
  private async syncOwnerLoginEmail(
    manager: EntityManager,
    tenantId: string,
    oldEmail: string | null,
    newEmail: string,
  ): Promise<string | null> {
    if (!oldEmail) return null;

    const rows: Array<{ id: string }> = await manager.query(
      `SELECT u.id FROM users u
         INNER JOIN user_roles ur ON ur."userId" = u.id
         INNER JOIN roles r ON r.id = ur."roleId"
        WHERE u."tenantId" = $1 AND r.slug = $2
          AND LOWER(u.email) = $3 AND u.deleted_at IS NULL
        LIMIT 1 FOR UPDATE OF u`,
      [tenantId, ROLE.OWNER, oldEmail.trim().toLowerCase()],
    );
    const ownerId = rows[0]?.id;
    if (!ownerId) return null;

    const clash = await manager
      .getRepository(User)
      .createQueryBuilder('o')
      .select('o.id')
      .where('LOWER(o.email) = :email', { email: newEmail })
      .andWhere('o.id <> :id', { id: ownerId })
      .getOne();
    if (clash) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This email is already registered to another account',
      });
    }

    await manager
      .getRepository(User)
      .update({ id: ownerId }, { email: newEmail });
    await manager
      .createQueryBuilder()
      .update(PasswordReset)
      .set({ used_at: new Date() })
      .where('"userId" = :userId AND used_at IS NULL', { userId: ownerId })
      .execute();
    return ownerId;
  }

  // ----------------------------------------------------------------------- //
  // Approval lifecycle (super-admin) — each transition is audited
  // ----------------------------------------------------------------------- //

  approve(id: string, actorId: string, reason?: string): Promise<Tenant> {
    return this.transition(id, {
      status: TenantApprovalStatus.APPROVED,
      isActive: true,
      action: 'APPROVED',
      actorId,
      reason,
    });
  }

  reject(id: string, actorId: string, reason?: string): Promise<Tenant> {
    return this.transition(id, {
      status: TenantApprovalStatus.REJECTED,
      isActive: false,
      action: 'REJECTED',
      actorId,
      reason,
    });
  }

  suspend(id: string, actorId: string, reason?: string): Promise<Tenant> {
    return this.transition(id, {
      status: TenantApprovalStatus.SUSPENDED,
      isActive: false,
      action: 'SUSPENDED',
      actorId,
      reason,
    });
  }

  /**
   * Transitions a tenant from PENDING_VERIFICATION to PENDING_APPROVAL.
   * Called automatically by TenantVerificationService when all submitted
   * documents for the tenant have been reviewed (approved or rejected).
   * The admin can then take the final approve/reject action.
   */
  markPendingApproval(id: string, actorId: string): Promise<Tenant> {
    return this.transition(id, {
      status: TenantApprovalStatus.PENDING_APPROVAL,
      isActive: false,
      action: 'PENDING_APPROVAL',
      actorId,
    });
  }

  async getApprovalEvents(id: string): Promise<TenantApprovalEvent[]> {
    await this.findById(id); // existence + (caller-enforced) scope
    return this.approvalEvents.find({
      where: { tenant: { id } },
      order: { created_at: 'DESC' },
    });
  }

  // ----------------------------------------------------------------------- //
  // Settings (1:1) — lazily created so legacy tenants still work
  // ----------------------------------------------------------------------- //

  async getSettings(tenantId: string): Promise<TenantSetting> {
    let settings = await this.settings.findOne({
      where: { tenant: { id: tenantId } },
    });
    if (!settings) {
      await this.findById(tenantId); // ensure the tenant exists
      settings = await this.settings.save(
        this.settings.create({ tenant: { id: tenantId } as Tenant }),
      );
    }
    return settings;
  }

  /** Whether the clinic's ready-made "Post-visit follow-up" rule is switched on. */
  private async hasActivePostVisitRule(tenantId: string): Promise<boolean> {
    const count = await this.dataSource.getRepository(NotificationRule).count({
      where: {
        tenant: { id: tenantId },
        rule_key: RULE_KEY.POST_VISIT_FOLLOWUP,
        is_active: true,
      },
    });
    return count > 0;
  }

  /**
   * Whether Settings → Reminders would duplicate the ready-made 24-hour
   * reminder: that rule is switched on AND Settings reminders have a message
   * to send (an active `appointment.reminder` rule) — the same condition the
   * rule library uses to refuse the reverse (`REMINDER_SETTINGS_CONFLICT`).
   */
  private async hasActive24hReminderRule(tenantId: string): Promise<boolean> {
    const rules = this.dataSource.getRepository(NotificationRule);
    const libraryRule = await rules.count({
      where: {
        tenant: { id: tenantId },
        rule_key: RULE_KEY.REMINDER_24H,
        is_active: true,
      },
    });
    if (libraryRule === 0) return false;
    const reminderMessage = await rules.count({
      where: {
        tenant: { id: tenantId },
        trigger_event: REMINDER_TRIGGER_EVENT,
        is_active: true,
      },
    });
    return reminderMessage > 0;
  }

  async updateSettings(
    tenantId: string,
    dto: UpdateTenantSettingsDto,
    actorUserId?: string,
  ): Promise<TenantSetting> {
    const settings = await this.getSettings(tenantId);
    const before = snapshotAudited(settings);
    const botWasEnabled = settings.bot_enabled;
    const aiModesBefore = {
      ai_schedule_mode: settings.ai_schedule_mode,
      ai_assignment_mode: settings.ai_assignment_mode,
    };

    // Switching the WhatsApp AI ON is only for a clinic whose plan includes it.
    // The inbound path refuses an un-entitled clinic regardless, but a switch
    // that reads "on" while the AI can never answer would mislead the owner —
    // so it is refused here, loudly, instead. Switching OFF is always allowed.
    if (dto.botEnabled === true && !botWasEnabled) {
      await this.access.assertAccess(tenantId, FeatureKey.AI_ASSISTANT, {
        surface: 'http',
        detail: 'PATCH /tenants/me/settings botEnabled',
      });
    }

    // Settings → Reminders at ~24h and the ready-made "24-hour reminder" rule
    // would both remind the patient a day ahead. The rule library refuses
    // switching that rule on while Settings sends one; this refuses the
    // reverse. Only a change INTO the ~24h state is checked (switching
    // reminders on, or adding a ~24h lead time), so re-saving never fails.
    const sends24h = (
      enabled: boolean | undefined,
      leads: number[] | undefined,
    ) => !!enabled && (leads ?? []).some(isNear24hReminder);
    if (
      sends24h(
        dto.remindersEnabled ?? settings.reminders_enabled,
        dto.reminderLeadMinutes ?? settings.reminder_lead_minutes,
      ) &&
      !sends24h(settings.reminders_enabled, settings.reminder_lead_minutes) &&
      (await this.hasActive24hReminderRule(tenantId))
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'The "24-hour reminder" automation is on. Turn it off before sending a reminder about a day ahead from Settings, or patients would get two reminders.',
        publicContext: { reason: 'REMINDER_24H_RULE_CONFLICT' },
      });
    }

    // Review requests and the ready-made "Post-visit follow-up" rule both
    // message the patient after a completed visit. Turning review requests ON
    // while that rule is active would send two messages for one visit, so it
    // is refused (the rule library refuses the reverse). Only the off → on
    // transition is checked: re-saving an unchanged form never fails.
    if (
      (dto.reviewRequestDelayMinutes?.length ?? 0) > 0 &&
      (settings.review_request_delay_minutes ?? []).length === 0 &&
      (await this.hasActivePostVisitRule(tenantId))
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'The "Post-visit follow-up" automation is on. Turn it off before switching on review requests, or patients would get two messages after each visit.',
        publicContext: { reason: 'POST_VISIT_RULE_CONFLICT' },
      });
    }

    Object.assign(settings, {
      booking_confirmation:
        dto.bookingConfirmation ?? settings.booking_confirmation,
      payment_required: dto.paymentRequired ?? settings.payment_required,
      cancellation_hours: dto.cancellationHours ?? settings.cancellation_hours,
      feedback_delay_minutes:
        dto.feedbackDelayMinutes ?? settings.feedback_delay_minutes,
      review_request_delay_minutes:
        dto.reviewRequestDelayMinutes ?? settings.review_request_delay_minutes,
      default_language: dto.defaultLanguage ?? settings.default_language,
      currency: dto.currency ?? settings.currency,
      bot_enabled: dto.botEnabled ?? settings.bot_enabled,
      ai_human_takeover_minutes:
        dto.aiHumanTakeoverMinutes ?? settings.ai_human_takeover_minutes,
      ai_schedule_mode: dto.aiScheduleMode ?? settings.ai_schedule_mode,
      ai_assignment_mode: dto.aiAssignmentMode ?? settings.ai_assignment_mode,
      // Blank or null removes the after-hours text (then nothing is sent).
      ai_after_hours_message:
        dto.aiAfterHoursMessage !== undefined
          ? dto.aiAfterHoursMessage?.trim() || null
          : (settings.ai_after_hours_message ?? null),
      enforce_staff_working_hours:
        dto.enforceStaffWorkingHours ?? settings.enforce_staff_working_hours,
      // The clinic's opt-in to the PUBLIC (anonymous) booking assistant. Every
      // public-discovery query gates on this column (`ELIGIBLE_CLINIC`), and
      // until now NOTHING wrote it: the DTO carried no field and this assign
      // list had no entry, so it stayed at its `false` default forever and
      // `list_cities` / `search_clinics` returned an empty set for every
      // visitor, on every environment. That is what surfaced in the widget as
      // "no clinics are available for booking" for clinics that plainly exist.
      public_booking_enabled:
        dto.publicBookingEnabled ?? settings.public_booking_enabled,
      // Spec 014 (Clinic Platform Completion) — S1/S2/S3 opt-in switches.
      // Fail-closed defaults; see the entity for why.
      self_cancellation_enabled:
        dto.selfCancellationEnabled ?? settings.self_cancellation_enabled,
      self_reschedule_enabled:
        dto.selfRescheduleEnabled ?? settings.self_reschedule_enabled,
      reminders_enabled: dto.remindersEnabled ?? settings.reminders_enabled,
      reminder_lead_minutes:
        dto.reminderLeadMinutes ?? settings.reminder_lead_minutes,
      updated_at: new Date(),
    });
    const saved = await this.settings.save(settings);

    if (dto.botEnabled !== undefined && dto.botEnabled !== botWasEnabled) {
      await this.activityAudit.record({
        tenantId,
        actorUserId,
        action: 'tenant.ai_assistant_toggled',
        entityType: 'tenant_settings',
        entityId: saved.id,
        before: { bot_enabled: botWasEnabled },
        after: { bot_enabled: dto.botEnabled },
      });
    }

    // Settings audit 2026-12-11 (T-13): every other setting change leaves a
    // trail too — one record carrying only the columns that changed. The AI
    // switch and AI modes keep their own dedicated records above/below.
    const changed = diffAudited(before, snapshotAudited(saved));
    if (changed) {
      await this.activityAudit.record({
        tenantId,
        actorUserId,
        action: 'tenant.settings_updated',
        entityType: 'tenant_settings',
        entityId: saved.id,
        before: changed.before,
        after: changed.after,
      });
    }

    const aiModesAfter = {
      ai_schedule_mode: saved.ai_schedule_mode,
      ai_assignment_mode: saved.ai_assignment_mode,
    };
    if (
      aiModesBefore.ai_schedule_mode !== aiModesAfter.ai_schedule_mode ||
      aiModesBefore.ai_assignment_mode !== aiModesAfter.ai_assignment_mode
    ) {
      await this.activityAudit.record({
        tenantId,
        actorUserId,
        action: 'tenant.ai_policy_updated',
        entityType: 'tenant_settings',
        entityId: saved.id,
        before: aiModesBefore,
        after: aiModesAfter,
      });
    }
    return saved;
  }

  // ----------------------------------------------------------------------- //
  // Internals
  // ----------------------------------------------------------------------- //

  private async transition(
    id: string,
    opts: {
      status: TenantApprovalStatus;
      isActive: boolean;
      action: string;
      actorId: string;
      reason?: string;
    },
  ): Promise<Tenant> {
    // Allowed approval-status transitions (current → permitted next states).
    const ALLOWED: Record<TenantApprovalStatus, TenantApprovalStatus[]> = {
      [TenantApprovalStatus.PENDING_VERIFICATION]: [
        TenantApprovalStatus.PENDING_APPROVAL,
        TenantApprovalStatus.APPROVED,
        TenantApprovalStatus.REJECTED,
      ],
      [TenantApprovalStatus.PENDING_APPROVAL]: [
        TenantApprovalStatus.APPROVED,
        TenantApprovalStatus.REJECTED,
      ],
      [TenantApprovalStatus.APPROVED]: [TenantApprovalStatus.SUSPENDED],
      [TenantApprovalStatus.REJECTED]: [TenantApprovalStatus.APPROVED],
      [TenantApprovalStatus.SUSPENDED]: [TenantApprovalStatus.APPROVED],
    };

    const updated = await this.dataSource.transaction(async (manager) => {
      const tenant = await manager.findOne(Tenant, { where: { id } });
      if (!tenant) {
        throw new AppError(ErrorCode.TENANT_NOT_FOUND);
      }

      if (!ALLOWED[tenant.approval_status]?.includes(opts.status)) {
        throw new AppError(ErrorCode.BAD_REQUEST, {
          message: `Invalid transition: ${tenant.approval_status} → ${opts.status}`,
        });
      }

      const previousStatus = tenant.approval_status;
      tenant.approval_status = opts.status;
      tenant.is_active = opts.isActive;
      await manager.save(tenant);

      // The clinic's one automatic free trial starts at its FIRST approval —
      // never at registration (it cannot use the product while pending) and
      // never again on a re-approval after SUSPENDED. FREE and PAID mode alike.
      if (opts.status === TenantApprovalStatus.APPROVED) {
        const trialStarted = await this.tenantTrial.startOnFirstApproval(
          manager,
          tenant.id,
          previousStatus,
        );
        // Owner decision D4: the welcome / "trial started" message is claimed in
        // this same transaction (no-op unless trial messaging is live).
        if (trialStarted) {
          await this.tenantTrial.claimWelcomeOnApproval(manager, tenant.id);
        }
      }

      // Auto-provision a default branch the first time a tenant becomes
      // APPROVED — no manual action required from the clinic owner. Guarded by
      // a count check (not just "on first approval") because APPROVED is
      // reachable multiple times per tenant (e.g. re-approval after
      // SUSPENDED), so this must stay idempotent rather than assume a single
      // approval event per tenant.
      if (opts.status === TenantApprovalStatus.APPROVED) {
        const existingBranches = await manager.count(Branch, {
          where: { tenant: { id: tenant.id } },
        });
        if (existingBranches === 0) {
          await manager.save(
            manager.create(Branch, {
              tenant,
              name: 'Main Branch',
              timezone: tenant.default_timezone || DEFAULT_TENANT_TIMEZONE,
              is_active: true,
            }),
          );
        }
      }

      await manager.save(
        manager.create(TenantApprovalEvent, {
          tenant,
          action: opts.action,
          reason: opts.reason,
          acted_by: opts.actorId,
        }),
      );
      return tenant;
    });

    // Committed: drop any access decision cached BEFORE this transition. A
    // clinic that was refused while pending (or suspended) has that refusal
    // cached for up to the cache TTL; without this its owner would still be
    // told "no active subscription" for seconds after the platform approved
    // the clinic and its trial started.
    this.access.invalidate(updated.id);
    return updated;
  }

  /**
   * Partial-update semantics for a NULLABLE text column: `undefined` leaves the
   * stored value alone, a blank string clears it to NULL, anything else is
   * written as sent. `dto.x ?? current` alone made an optional field impossible
   * to empty — the form's "clear it" was answered 200 and the old value came back.
   */
  private optionalText<T extends string | undefined>(
    next: string | undefined,
    current: T,
  ): string | null | T {
    if (next === undefined) return current;
    return next.trim() === '' ? null : next;
  }

  private async assertSlugAvailable(slug: string): Promise<void> {
    const exists = await this.tenants.findOne({ where: { slug } });
    if (exists) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A clinic with this slug already exists',
      });
    }
  }

  private async assertContactEmailAvailable(
    email: string,
    exceptTenantId?: string,
  ): Promise<void> {
    const qb = this.tenants
      .createQueryBuilder('t')
      .select('t.id')
      .where('LOWER(t.contact_email) = :email', { email: email.toLowerCase() });
    if (exceptTenantId) qb.andWhere('t.id <> :id', { id: exceptTenantId });
    if (await qb.getOne()) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This contact email is already in use',
      });
    }
  }
}

/**
 * The `tenant_settings` columns the generic `tenant.settings_updated` audit
 * covers — every column the settings PATCH writes except the three that keep
 * their own dedicated records (`bot_enabled` → `tenant.ai_assistant_toggled`,
 * the AI modes → `tenant.ai_policy_updated`).
 */
const AUDITED_SETTING_COLUMNS = [
  'booking_confirmation',
  'payment_required',
  'cancellation_hours',
  'feedback_delay_minutes',
  'review_request_delay_minutes',
  'default_language',
  'currency',
  'ai_human_takeover_minutes',
  'ai_after_hours_message',
  'enforce_staff_working_hours',
  'public_booking_enabled',
  'self_cancellation_enabled',
  'self_reschedule_enabled',
  'reminders_enabled',
  'reminder_lead_minutes',
] as const satisfies readonly (keyof TenantSetting)[];

type AuditedSettings = Record<
  (typeof AUDITED_SETTING_COLUMNS)[number],
  unknown
>;

function snapshotAudited(row: TenantSetting): AuditedSettings {
  const out = {} as AuditedSettings;
  for (const k of AUDITED_SETTING_COLUMNS) {
    const v = row[k];
    out[k] = Array.isArray(v) ? [...v] : (v ?? null);
  }
  return out;
}

/** Only the columns whose value changed, or null when none did. */
function diffAudited(
  before: AuditedSettings,
  after: AuditedSettings,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of AUDITED_SETTING_COLUMNS) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      b[k] = before[k];
      a[k] = after[k];
    }
  }
  return Object.keys(a).length > 0 ? { before: b, after: a } : null;
}
