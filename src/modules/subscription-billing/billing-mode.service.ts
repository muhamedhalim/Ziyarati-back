import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';

import { SystemSetting } from '../../entities/System&Lookup/SystemSetting';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import {
  PlatformAdminAuditService,
  PLATFORM_ADMIN_AUDIT_ACTION,
} from '../platform/platform-admin-audit.service';
import {
  BillingMode,
  BILLING_MODE_SETTING_KEY,
  DEFAULT_BILLING_MODE,
} from './platform-billing.constants';
import { AccessCacheService } from './access-cache.service';

/**
 * Global platform billing mode (Mode A: free / Mode B: paid).
 *
 * Persisted in the existing platform-owned `system_settings` table (key
 * `billing.mode`), so the switch is:
 *   - runtime (no redeploy) — flipping the setting takes effect immediately,
 *   - schema-free (no new table / no DB restructuring),
 *   - non-destructive (no subscription/user state is touched when toggling).
 *
 * Reads are cached briefly: the mode is consulted on every gated request but
 * changes only by a deliberate super-admin action, so a short TTL keeps the hot
 * path off the database without making the switch feel laggy. `set()` refreshes
 * the cache immediately so the operator sees their change at once.
 *
 * Multi-replica note (L7 — docs/CACHING_QUEUES_AUDIT.md): `cached` is a
 * PER-PROCESS field. `set()`'s immediate refresh only applies to the replica
 * that handled the write; every other replica keeps serving the previous
 * mode for up to `CACHE_TTL_MS`. Accepted for the same reason as
 * `SystemSettingService`'s identical pattern: this changes rarely and
 * deliberately, so a bounded 15s cross-replica lag is cheaper than making
 * the hottest gate in the request path (every gated request) pay for a
 * cross-replica-consistent cache.
 *
 * Managed ONLY by the super admin (enforced at the controller via RolesGuard).
 */
@Injectable()
export class BillingModeService {
  private readonly logger = new Logger('BillingModeService');
  private static readonly CACHE_TTL_MS = 15_000;

  private cached?: { mode: BillingMode; at: number };

  constructor(
    @InjectRepository(SystemSetting)
    private readonly settings: Repository<SystemSetting>,
    private readonly audit: PlatformAdminAuditService,
    private readonly tenantContext: TenantContextService,
    private readonly accessCache: AccessCacheService,
  ) {
    // TE-13: another replica flipping the mode publishes a platform-wide
    // invalidation; drop the per-process mode cache with it (no 15s lag).
    this.accessCache.onInvalidate?.((tenantId) => {
      if (tenantId === '*') this.cached = undefined;
    });
  }

  /**
   * Whether an operator has ever chosen a mode. `configured: false` means the
   * platform is running on the FREE *default*, where no trial or subscription
   * expiry is enforced for anyone — the single most common reason "services keep
   * working after the trial ends". Read straight from the database (not cached).
   */
  async describe(): Promise<{ mode: BillingMode; configured: boolean }> {
    const setting = await this.settings.findOne({
      where: { key: BILLING_MODE_SETTING_KEY },
    });
    const raw = (setting?.value as { mode?: string } | undefined)?.mode;
    const configured = raw === BillingMode.PAID || raw === BillingMode.FREE;
    return { mode: await this.get(), configured };
  }

  /** Loud, one-time boot signal when expiry enforcement is off in production. */
  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV !== 'production') return;
    try {
      const { mode, configured } = await this.describe();
      if (mode !== BillingMode.PAID) {
        this.logger.warn(
          `Billing mode is FREE${configured ? '' : ' (default — never configured)'}: ` +
            'trial and subscription expiry are NOT enforced for any clinic. ' +
            'Switch to PAID (PUT /platform/billing/mode) once ready.',
        );
      }
    } catch (err) {
      this.logger.warn(
        `Billing mode boot check failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * The active global mode (cached). Defaults to FREE when never configured.
   *
   * FND-047: pass the caller's `manager` when this is reached from inside an
   * open `dataSource.transaction()` (e.g. via `AccessControlService.isEnforced`
   * → `UsageService.incrementIfWithinLimit`) — a cache MISS then reads through
   * that same connection instead of borrowing a second one from the pool. A
   * cache HIT never touches the database at all, manager or not.
   */
  async get(manager?: EntityManager): Promise<BillingMode> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < BillingModeService.CACHE_TTL_MS) {
      return this.cached.mode;
    }
    const mode = await this.read(manager);
    this.cached = { mode, at: now };
    return mode;
  }

  /** True when paid enforcement is globally active (Mode B). */
  async isPaidMode(manager?: EntityManager): Promise<boolean> {
    return (await this.get(manager)) === BillingMode.PAID;
  }

  /** Super-admin switch. Upserts the setting and refreshes the cache. */
  async set(mode: BillingMode): Promise<{ mode: BillingMode }> {
    let setting = await this.settings.findOne({
      where: { key: BILLING_MODE_SETTING_KEY },
    });
    const previousMode =
      (setting?.value as { mode?: string } | undefined)?.mode ??
      DEFAULT_BILLING_MODE;
    if (setting) {
      setting.value = { mode };
    } else {
      setting = this.settings.create({
        key: BILLING_MODE_SETTING_KEY,
        value: { mode },
      });
    }
    const saved = await this.settings.save(setting);
    this.cached = { mode, at: Date.now() };
    // Every tenant's decision just changed — this is precedence rule 2, and it
    // is the single flip that turns the whole platform from ungated to gated.
    // Busting cross-replica here is what removes the documented 15s lag on the
    // hottest gate in the request path.
    this.accessCache.invalidateAll();
    this.logger.log(`Global billing mode set to "${mode}"`);
    // FND-015: this is a platform-wide, immediately-effective switch — every
    // change is audited, whether it's a genuine flip or a no-op re-set.
    await this.audit.record({
      action: PLATFORM_ADMIN_AUDIT_ACTION.BILLING_MODE_SET,
      userId: this.tenantContext.getUser()?.id,
      entityType: 'billing_mode',
      entityId: saved.id,
      before: { mode: previousMode },
      after: { mode },
    });
    return { mode };
  }

  /**
   * Refreshes this replica after the mode was written by someone else's
   * transaction (the paid-activation command writes `billing.mode` together with
   * the clinics' trial windows, atomically). Call it AFTER that commit; it does
   * not write, so a rolled-back activation never leaves a stale cache behind.
   */
  adoptCommitted(mode: BillingMode): void {
    this.cached = { mode, at: Date.now() };
    this.accessCache.invalidateAll();
  }

  private async read(manager?: EntityManager): Promise<BillingMode> {
    const repo = manager ? manager.getRepository(SystemSetting) : this.settings;
    const setting = await repo.findOne({
      where: { key: BILLING_MODE_SETTING_KEY },
    });
    const raw = (setting?.value as { mode?: string } | undefined)?.mode;
    return raw === BillingMode.PAID
      ? BillingMode.PAID
      : raw === BillingMode.FREE
        ? BillingMode.FREE
        : DEFAULT_BILLING_MODE;
  }
}
