import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
  Not,
  Repository,
} from 'typeorm';

import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';
import { countResource } from '../subscription-billing/resource-counts';
import { UsageService } from '../subscription-billing/usage.service';
import { EncryptionService } from '../../common/crypto/encryption.service';

import { MetaGraphClient } from './meta/meta-graph.client';

import { WhatsappAccountResolver } from './routing/whatsapp-account.resolver';
import { CreateWhatsappAccountDto } from './dto/create-whatsapp-account.dto';
import { UpdateWhatsappAccountDto } from './dto/update-whatsapp-account.dto';
import { WhatsappAccountFilterDto } from './dto/whatsapp-account-filter.dto';
import {
  WHATSAPP_ACCOUNT_MODE,
  WHATSAPP_CONNECTION_STATUS,
  WHATSAPP_ONBOARDING_TYPE,
  WHATSAPP_PROVIDER,
  WHATSAPP_REGISTRATION_STATUS,
} from './whatsapp.constants';

/**
 * WhatsApp accounts — a tenant's connected (or to-be-connected) numbers.
 *
 * SCOPE OF THIS SERVICE: lifecycle and settings only. It deliberately cannot
 * write credentials — `access_token` / `waba_id` / `phone_number_id` are set
 * exclusively by MetaEmbeddedSignupService, which proves ownership with Meta
 * first. That split is why no client-supplied token can ever reach the DB.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }`, every create
 * stamps it, and a referenced branch is re-validated against the tenant.
 *
 * SECURITY: reads return a SAFE VIEW that omits `access_token` entirely,
 * exposing only `hasCredentials`.
 */
@Injectable()
export class WhatsappAccountService {
  private readonly logger = new Logger('WhatsappAccountService');

  constructor(
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    @InjectRepository(Branch) private readonly branches: Repository<Branch>,
    private readonly resolver: WhatsappAccountResolver,
    private readonly dataSource: DataSource,
    private readonly usage: UsageService,
    private readonly graph: MetaGraphClient,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * Creates an UNCONNECTED account slot (connection_status = PENDING). It
   * cannot send until Embedded Signup attaches a real credential to it.
   */
  async create(tenantId: string, dto: CreateWhatsappAccountDto) {
    if (dto.branchId) await this.assertBranch(tenantId, dto.branchId);

    const account = this.accounts.create({
      tenant: { id: tenantId } as Tenant,
      branch: dto.branchId ? ({ id: dto.branchId } as Branch) : null,
      mode: dto.mode ?? WHATSAPP_ACCOUNT_MODE.CUSTOM,
      provider: WHATSAPP_PROVIDER.META_CLOUD,
      connection_status: WHATSAPP_CONNECTION_STATUS.PENDING,
      is_active: dto.isActive ?? true,
    });
    // Plan limit: max_whatsapp_numbers, counted and inserted under one lock.
    const saved = await this.usage.withCountCap(
      tenantId,
      [{ resource: 'whatsappNumbers' }],
      (manager) => countResource(manager, tenantId, 'whatsappNumbers'),
      (manager) => manager.getRepository(WhatsappAccount).save(account),
    );

    if (dto.isDefault) await this.setDefault(tenantId, saved.id);
    return this.findOne(tenantId, saved.id);
  }

  async findAll(tenantId: string, filter: WhatsappAccountFilterDto) {
    const where: FindOptionsWhere<WhatsappAccount> = {
      tenant: { id: tenantId },
    };
    if (filter.branchId) where.branch = { id: filter.branchId };
    if (filter.mode) where.mode = filter.mode;
    if (filter.isActive !== undefined)
      where.is_active = filter.isActive === 'true';

    const [rows, total] = await this.accounts.findAndCount({
      where,
      relations: { branch: true },
      // Default first: it is the answer to "which number does this clinic use?"
      order: { is_default: 'DESC', created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return {
      data: rows.map((a) => this.toView(a)),
      total,
      page: filter.page,
      limit: filter.limit,
    };
  }

  async findOne(tenantId: string, id: string) {
    const account = await this.loadEntity(tenantId, id);
    return this.toView(account);
  }

  /**
   * The tenant's accounts that can actually send right now — what a campaign's
   * "send from" picker must offer.
   *
   * Delegates to WhatsappAccountResolver.usableAccounts rather than re-deriving
   * eligibility: if the UI applied its own rules they would drift, and the user
   * would be offered a number the sender then rejects. One definition, two
   * readers.
   */
  async findEligible(tenantId: string) {
    const usable = await this.resolver.usableAccounts(tenantId);
    // `usableAccounts` doesn't join the branch (the send path doesn't need it),
    // but the picker shows branch labels — so reload with the relation.
    const withBranch = await this.accounts.find({
      where: { id: In(usable.map((a) => a.id)) },
      relations: { branch: true },
      order: { is_default: 'DESC', created_at: 'ASC' },
    });
    return withBranch.map((a) => this.toView(a));
  }

  async update(tenantId: string, id: string, dto: UpdateWhatsappAccountDto) {
    const account = await this.loadEntity(tenantId, id);

    if (dto.branchId !== undefined) {
      if (dto.branchId) {
        await this.assertBranch(tenantId, dto.branchId);
        account.branch = { id: dto.branchId } as Branch;
      } else {
        // Explicit null ⇒ promote to a tenant-level number.
        account.branch = null;
      }
    }
    if (dto.mode !== undefined) account.mode = dto.mode;
    if (dto.isActive !== undefined) account.is_active = dto.isActive;
    await this.accounts.save(account);

    if (dto.isDefault === true) await this.setDefault(tenantId, id);
    return this.findOne(tenantId, id);
  }

  async setActive(tenantId: string, id: string, active: boolean) {
    const account = await this.loadEntity(tenantId, id);
    account.is_active = active;
    // A deactivated number must not remain the default others fall back to.
    if (!active) account.is_default = false;
    await this.accounts.save(account);
    return this.findOne(tenantId, id);
  }

  /**
   * Makes `id` the tenant's default sending number.
   *
   * Transactional and unset-then-set: the DB enforces at most one live default
   * per tenant (partial unique index), so setting a new one without clearing the
   * old in the same transaction would violate it. This is the explicit answer to
   * "which number?" that replaced Phase 1's implicit oldest-row guess.
   */
  async setDefault(tenantId: string, id: string) {
    const account = await this.loadEntity(tenantId, id);
    if (!account.is_active) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'An inactive WhatsApp account cannot be the default.',
      });
    }

    await this.dataSource.transaction(async (mgr) => {
      await mgr.update(
        WhatsappAccount,
        {
          tenant: { id: tenantId },
          is_default: true,
          deleted_at: IsNull(),
          id: Not(id),
        },
        { is_default: false },
      );
      await mgr.update(WhatsappAccount, { id }, { is_default: true });
    });
    return this.findOne(tenantId, id);
  }

  /**
   * Disconnects a number: it stops sending immediately, but nothing is lost.
   *
   * What this deliberately does NOT do:
   *  - it does not delete the row, so conversations, messages, campaigns and
   *    audit history that reference this account stay intact and readable;
   *  - it does not clear `access_token`. Reconnecting re-runs Embedded Signup
   *    and overwrites the credential anyway, so wiping it here would buy no
   *    security while making a "did the disconnect work?" diagnosis harder.
   *    Sending is blocked by `connection_status`, not by the absence of a token
   *    (WhatsappAccountResolver.isSendable) — the credential is encrypted at
   *    rest either way.
   *
   * It DOES clear `is_default`: a number that cannot send must never be the one
   * everything else silently falls back to.
   *
   * Idempotent — disconnecting an already-disconnected account is a no-op.
   */
  async disconnect(tenantId: string, id: string) {
    const account = await this.loadEntity(tenantId, id);

    account.connection_status = WHATSAPP_CONNECTION_STATUS.DISCONNECTED;
    account.is_default = false;
    await this.accounts.save(account);

    this.logger.log(`Tenant ${tenantId} disconnected WhatsApp account ${id}`);
    return this.findOne(tenantId, id);
  }

  /**
   * Removes a number from the clinic.
   *
   * Locally: a soft-delete — it frees the phone number for reconnection (the
   * unique index is partial on deleted_at IS NULL) and preserves history.
   *
   * At Meta: when this was the LAST live number on its WABA (across every
   * clinic), our app is unsubscribed from that WABA's webhooks. Before this,
   * a removed number kept streaming events to the platform webhook forever
   * (production, Dec 2026: ~120 "unknown phone_number_id" events within a
   * day of a removal). Nothing else is touched at Meta: the WABA, the
   * number's registration and a Coexistence clinic's WhatsApp Business App
   * are left alone. Reconnecting re-runs Embedded Signup, which subscribes
   * again before it saves anything.
   *
   * Ordering and failure semantics:
   *  - the local delete commits first, under the same `wa-waba:<id>` advisory
   *    lock signup's `persist` takes, so "is anyone else on this WABA?" is
   *    answered against committed rows;
   *  - the Meta call is best-effort and never undoes the delete the clinic
   *    asked for: a failure is logged as `META_WABA_UNSUBSCRIBE_FAILED` (with
   *    Meta's code, never a token) so it is visible, and the webhook keeps
   *    storing any stray events tenant-less, as it already does;
   *  - after unsubscribing, the WABA is re-checked under the lock: if a
   *    signup for it saved a live row meanwhile, the subscription is restored
   *    with that row's credential so the new connection is not left deaf.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    const account = await this.loadEntity(tenantId, id);
    const wabaId = account.waba_id ?? null;

    const { lastOnWaba, encryptedToken } = await this.dataSource.transaction(
      async (mgr) => {
        if (wabaId) await this.lockWaba(mgr, wabaId);
        const repo = mgr.getRepository(WhatsappAccount);
        // Re-read under the lock: a concurrent DELETE of the same number may
        // have committed since `loadEntity`, and a reconnect may have moved the
        // row to another WABA (then the lock above is the wrong one).
        const current = await repo.findOne({
          where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
        });
        if (!current) {
          throw new AppError(ErrorCode.NOT_FOUND, {
            message: 'WhatsApp account not found',
          });
        }
        if ((current.waba_id ?? null) !== wabaId) {
          throw new AppError(ErrorCode.CONFLICT, {
            message:
              'This WhatsApp number was reconnected while it was being removed. Refresh and try again.',
          });
        }
        await repo.softRemove(current);
        return {
          lastOnWaba: wabaId
            ? (await this.liveAccountsOnWaba(mgr, wabaId)) === 0
            : false,
          encryptedToken: current.access_token ?? null,
        };
      },
    );

    if (!wabaId || !lastOnWaba) return;
    if (!encryptedToken) {
      // Never connected through Embedded Signup — we never subscribed.
      this.logger.log(
        `META_WABA_UNSUBSCRIBE_SKIPPED tenant=${tenantId} account=${id} waba=${wabaId} reason=no_credential`,
      );
      return;
    }
    await this.unsubscribeWaba(tenantId, id, wabaId, encryptedToken);
  }

  private async unsubscribeWaba(
    tenantId: string,
    accountId: string,
    wabaId: string,
    encryptedToken: string,
  ): Promise<void> {
    const where = `tenant=${tenantId} account=${accountId} waba=${wabaId}`;
    this.logger.log(`META_WABA_UNSUBSCRIBE_STARTED ${where}`);
    try {
      const outcome = await this.graph.unsubscribeAppFromWaba(
        wabaId,
        this.encryption.decrypt(encryptedToken),
      );
      this.logger.log(`META_WABA_UNSUBSCRIBED ${where} outcome=${outcome}`);
    } catch (err) {
      this.logger.warn(
        `META_WABA_UNSUBSCRIBE_FAILED ${where} ${describeFailure(err)}`,
      );
      return;
    }
    await this.restoreSubscriptionIfReconnected(where, wabaId);
  }

  /**
   * Closes the window where a signup for the same WABA subscribed before our
   * unsubscribe but saved its row after our delete: if a live row exists now,
   * subscribe again with ITS credential.
   */
  private async restoreSubscriptionIfReconnected(
    where: string,
    wabaId: string,
  ): Promise<void> {
    try {
      const live = await this.dataSource.transaction(async (mgr) => {
        await this.lockWaba(mgr, wabaId);
        return mgr.getRepository(WhatsappAccount).findOne({
          where: { waba_id: wabaId, deleted_at: IsNull() },
          order: { connected_at: 'DESC' },
        });
      });
      if (!live?.access_token) return;
      await this.graph.subscribeAppToWaba(
        wabaId,
        this.encryption.decrypt(live.access_token),
      );
      this.logger.warn(
        `META_WABA_SUBSCRIPTION_RESTORED ${where} liveAccount=${live.id}`,
      );
    } catch (err) {
      this.logger.error(
        `META_WABA_SUBSCRIPTION_RESTORE_FAILED ${where} ${describeFailure(err)}`,
      );
    }
  }

  private async lockWaba(mgr: EntityManager, wabaId: string): Promise<void> {
    // Same key as MetaEmbeddedSignupService.persist — one lock per WABA.
    await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `wa-waba:${wabaId}`,
    ]);
  }

  private async liveAccountsOnWaba(
    mgr: EntityManager,
    wabaId: string,
  ): Promise<number> {
    // Deliberately NOT tenant-scoped: the subscription is per WABA, so it may
    // only be dropped when no clinic at all still uses it.
    return mgr
      .getRepository(WhatsappAccount)
      .count({ where: { waba_id: wabaId, deleted_at: IsNull() } });
  }

  /** Connection health for the UI. Reflects Meta's view + the operator's switch. */
  async connectionStatus(tenantId: string, id: string) {
    const a = await this.loadEntity(tenantId, id);
    const hasCredentials = !!a.access_token;
    const expired =
      !!a.token_expires_at && a.token_expires_at.getTime() <= Date.now();
    return {
      accountId: a.id,
      isActive: a.is_active,
      connectionStatus: expired
        ? WHATSAPP_CONNECTION_STATUS.EXPIRED
        : a.connection_status,
      phoneNumberConfigured: !!a.phone_number_id,
      wabaConfigured: !!a.waba_id,
      hasCredentials,
      displayPhoneNumber: a.display_phone_number,
      verifiedName: a.verified_name,
      isDefault: a.is_default,
      connectedAt: a.connected_at,
      lastSyncedAt: a.last_synced_at,
      tokenExpiresAt: a.token_expires_at,
      connected:
        a.is_active &&
        hasCredentials &&
        !expired &&
        a.connection_status === WHATSAPP_CONNECTION_STATUS.CONNECTED &&
        a.registration_status !== WHATSAPP_REGISTRATION_STATUS.NOT_REGISTERED,
      registrationStatus: a.registration_status ?? null,
      registrationError: a.registration_error ?? null,
      registeredAt: a.registered_at ?? null,
      onboardingType: a.onboarding_type,
      isOnBizApp: a.is_on_biz_app,
      platformType: a.platform_type,
      // Only meaningful for a COEXISTENCE account — omitted for STANDARD so
      // the frontend has one clear signal ("is this object present?") instead
      // of reading four always-null fields.
      coexistence:
        a.onboarding_type === WHATSAPP_ONBOARDING_TYPE.COEXISTENCE
          ? {
              stateSyncStatus: a.coexistence_state_sync_status,
              stateSyncAt: a.coexistence_state_sync_at,
              historySyncStatus: a.coexistence_history_sync_status,
              historySyncAt: a.coexistence_history_sync_at,
              lastSyncError: a.coexistence_last_sync_error,
            }
          : undefined,
    };
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  private async loadEntity(
    tenantId: string,
    id: string,
  ): Promise<WhatsappAccount> {
    const account = await this.accounts.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { branch: true },
    });
    if (!account) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'WhatsApp account not found',
      });
    }
    return account;
  }

  private async assertBranch(
    tenantId: string,
    branchId: string,
  ): Promise<void> {
    const ok = await this.branches.exists({
      where: { id: branchId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Branch not found in this tenant',
      });
    }
  }

  /** Strips the access_token secret, exposing only whether credentials exist. */
  private toView(account: WhatsappAccount) {
    // `registration_pin` is `select: false`; dropped here as well in case a
    // caller ever selects it.
    const { access_token, registration_pin: _pin, ...rest } = account;
    return { ...rest, hasCredentials: !!access_token };
  }
}

/**
 * A loggable reason for a failed Meta call: Meta's own code/subcode and HTTP
 * status (from AppError.internalContext) or the error's type. Never the
 * message of a non-AppError (could echo a request), never a token.
 */
function describeFailure(err: unknown): string {
  if (err instanceof AppError) {
    const ctx = (err.internalContext ?? {}) as {
      httpStatus?: number;
      metaCode?: number;
      metaSubcode?: number;
    };
    return (
      `http=${ctx.httpStatus ?? '-'} code=${ctx.metaCode ?? '-'} ` +
      `subcode=${ctx.metaSubcode ?? '-'} reason=${err.message}`
    );
  }
  return `reason=${(err as Error)?.name ?? 'unknown'}`;
}
