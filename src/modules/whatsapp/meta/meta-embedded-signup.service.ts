import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Not, Repository } from 'typeorm';

import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { Branch } from '../../../entities/SaaS-Core/Branch';
import { AppError, ErrorCode } from '../../../common/errors';
import { isUniqueViolation } from '../../../common/errors/typeorm-error.mapper';
import { countResource } from '../../subscription-billing/resource-counts';
import { UsageService } from '../../subscription-billing/usage.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';

import { MetaConfig } from './meta.config';
import { MetaGraphClient } from './meta-graph.client';
import { isWabaAccessError } from './template-sync-failure';
import { CompleteEmbeddedSignupDto } from '../dto/complete-embedded-signup.dto';
import { SignupDiagnosticDto } from '../dto/signup-diagnostic.dto';
import { scrubFailureReason } from '../../../common/utils/log-scrubber.util';
import {
  COEXISTENCE_SYNC_STATUS,
  WHATSAPP_ACCOUNT_MODE,
  WHATSAPP_CONNECTION_STATUS,
  WHATSAPP_ONBOARDING_TYPE,
  WHATSAPP_PROVIDER,
  WHATSAPP_REGISTRATION_STATUS,
} from '../whatsapp.constants';
import { WhatsappPhoneRegistrationService } from './whatsapp-phone-registration.service';
import { QueueService } from '../../../queue/queue.service';

/**
 * Scopes the Embedded Signup flow must have granted. If Meta hands back a token
 * without these, the connection would appear to succeed and then fail on the
 * first send — better to reject it during onboarding while the user is still
 * looking at the screen.
 */
const REQUIRED_SCOPES = [
  'whatsapp_business_management',
  'whatsapp_business_messaging',
];

/**
 * A clinic's connected-number allowance. `limit`/`remaining` are null when no cap
 * applies (an unlimited plan, a running trial, free access, a feature grant).
 * Every live account row counts, connected or not: removing a number frees its
 * slot, disconnecting or deactivating it does not.
 */
export interface WhatsappNumberCapacity {
  used: number;
  limit: number | null;
  remaining: number | null;
  canConnectNew: boolean;
}

/** Machine-readable reasons a clinic's Embedded Signup was refused by Meta (gap 14). */
export const META_SIGNUP_REFUSAL = {
  /** Meta withheld the WhatsApp permissions from the authorization. */
  PERMISSIONS_NOT_GRANTED: 'META_PERMISSIONS_NOT_GRANTED',
  /** Meta refused the platform access to the clinic's WABA / number. */
  ACCESS_NOT_GRANTED: 'META_ACCESS_NOT_GRANTED',
} as const;

/**
 * Meta Embedded Signup — the onboarding flow that makes ZiyaraTech an
 * Independent Tech Provider.
 *
 * The browser opens Meta's dialog with our APP ID + CONFIG ID (the only Meta
 * values it ever sees), the clinic picks/creates its own Meta Business, WABA and
 * phone number, and Meta hands the browser a SHORT-LIVED authorization code.
 * That code is all the frontend posts back here. Everything that follows —
 * exchanging it for a real token, validating it, subscribing the webhook,
 * storing the credential — happens server-side, which is precisely why the
 * frontend can never hold a permanent Meta access token.
 *
 * Order matters and each step is a gate:
 *   1. exchange code → token            (needs the app secret; server-only)
 *   2. debug_token                      (proves the token was minted for OUR
 *                                        app, not replayed from another — the
 *                                        step that stops WABA-injection)
 *   3. read the WABA + phone number     (proves the token really controls what
 *                                        the client claims it does; we never
 *                                        trust the ids from the request body)
 *   4. subscribe the WABA to our webhook (without it, no inbound events ever
 *                                        arrive — onboarding is incomplete)
 *   5. persist, encrypted, under the AUTHENTICATED tenant
 *   6. STANDARD only: register the number for Cloud API use (a failure is
 *      recorded on the row, not fatal — it can be retried from the account).
 *      A Coexistence number is NEVER registered.
 *
 * Tenant isolation: the tenantId comes from TenantContextService via the
 * controller — never from the request. A phone number already connected to
 * another tenant is rejected (409), and the DB's partial unique index backstops
 * the race.
 */
@Injectable()
export class MetaEmbeddedSignupService {
  private readonly logger = new Logger('MetaEmbeddedSignupService');
  /** Browser-side breadcrumbs (see recordClientDiagnostic). */
  private readonly clientLogger = new Logger('MetaEmbeddedSignupClient');

  constructor(
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    private readonly graph: MetaGraphClient,
    private readonly config: MetaConfig,
    private readonly encryption: EncryptionService,
    private readonly queue: QueueService,
    private readonly usage: UsageService,
    private readonly registration: WhatsappPhoneRegistrationService,
  ) {}

  /**
   * The public identifiers the frontend needs to launch the dialog. Returns
   * ONLY appId/configId/graphVersion — never the app secret.
   */
  publicConfig() {
    return this.config.requirePublicConfig();
  }

  /**
   * Records one browser-side breadcrumb of an Embedded Signup attempt.
   *
   * The dialog runs entirely between the clinic's browser and Meta, so a
   * failure there (SDK blocked, Meta's dialog reporting an ERROR, the clinic
   * closing it) never reaches `/complete` and used to leave no server-side
   * trace at all. Each line carries the browser's `attemptId`; the request
   * id, user and tenant are attached by the logger's request context, and a
   * failed `/complete` is joined via `requestId`.
   *
   * Logged under its own context so CloudWatch can isolate it:
   *   filter context = "MetaEmbeddedSignupClient" and message like /attempt=<id>/
   * Nothing logged here can be a credential (see SignupDiagnosticDto); Meta's
   * error text is scrubbed of token-, email- and number-shaped values anyway.
   */
  recordClientDiagnostic(tenantId: string, dto: SignupDiagnosticDto): void {
    const parts: string[] = [
      `${dto.event}`,
      `tenant=${tenantId}`,
      `attempt=${dto.attemptId}`,
    ];
    const add = (key: string, value: string | number | undefined) => {
      if (value !== undefined && value !== '') parts.push(`${key}=${value}`);
    };
    add('flow', dto.flow);
    add('detail', dto.detail);
    add('step', dto.step);
    add('waba', dto.wabaId);
    add('phone', dto.phoneNumberId);
    add('metaCode', dto.metaErrorCode);
    add('metaSession', dto.metaSessionId);
    add('serverRequest', dto.requestId);
    add('errorCode', dto.errorCode);
    add('elapsedMs', dto.elapsedMs);
    if (dto.metaErrorMessage) {
      parts.push(
        // One line, no quote breakout: a forged report cannot fake a log line.
        `metaMessage="${oneLine(scrubFailureReason(dto.metaErrorMessage, 300)).replace(/"/g, "'")}"`,
      );
    }
    const line = parts.join(' ');
    const failed =
      dto.event.endsWith('_FAILED') ||
      dto.event === 'META_SIGNUP_ERROR' ||
      dto.event === 'META_SIGNUP_WABA_MISSING' ||
      dto.event === 'META_LOGIN_TIMEOUT';
    if (failed) this.clientLogger.warn(line);
    else this.clientLogger.log(line);
  }

  /**
   * Lightweight, always-200 status check for the frontend to gate the Connect
   * button WITHOUT treating "not configured yet" as an error to retry.
   * `publicConfig()` above throws 422 when incomplete (correct for the
   * onboarding dialog itself, which genuinely cannot proceed); this exists
   * because a boolean is a cleaner signal for a UI decision than parsing an
   * error response. Never returns a secret — `embeddedSignupConfigured` is a
   * derived boolean, not a value.
   */
  async status(tenantId: string): Promise<{
    configured: boolean;
    numbers: WhatsappNumberCapacity;
  }> {
    return {
      configured: this.config.embeddedSignupConfigured,
      numbers: await this.numberCapacity(tenantId),
    };
  }

  /**
   * The clinic's WhatsApp number allowance as the cap will apply it: the same
   * count and the same effective limit (`UsageService.resourceCapacity`), so the
   * screen and the refusal agree. `canConnectNew` says whether a NEW number
   * would be admitted right now: under the limit, unlimited, or a reserved slot
   * to fill. Reconnecting a number the clinic already holds never needs room.
   */
  async numberCapacity(tenantId: string): Promise<WhatsappNumberCapacity> {
    const [{ used, limit }, slot] = await Promise.all([
      this.usage.resourceCapacity(tenantId, 'whatsappNumbers'),
      this.adoptableSlot(this.accounts.manager, tenantId),
    ]);
    const remaining = limit === null ? null : Math.max(limit - used, 0);
    return {
      used,
      limit,
      remaining,
      canConnectNew: limit === null || used < limit || !!slot,
    };
  }

  /**
   * Completes onboarding for the authenticated tenant and returns the connected
   * account (safe view — no token).
   */
  async complete(
    tenantId: string,
    dto: CompleteEmbeddedSignupDto,
  ): Promise<WhatsappAccount> {
    // Fail before touching Meta if the branch is bogus — a cheap, tenant-scoped
    // check that also stops branch-id probing across tenants.
    if (dto.branchId) await this.assertBranch(tenantId, dto.branchId);
    // A clinic with no room for a number is refused before Meta is called.
    await this.assertNumberSlot(tenantId, dto.phoneNumberId);

    this.stage(tenantId, 'META_EMBEDDED_SIGNUP_CALLBACK_RECEIVED');

    // ── 1. Code → token (server-side only; requires the app secret) ────────
    const exchanged = await this.trace(
      tenantId,
      'META_OAUTH_CODE_EXCHANGE',
      () => this.graph.exchangeCode(dto.code),
    );

    // ── 2. Prove the token belongs to OUR app and can do what we need ──────
    const debug = await this.trace(tenantId, 'META_TOKEN_INTROSPECTION', () =>
      this.graph.debugToken(exchanged.accessToken),
    );
    this.assertTokenTrustworthy(debug);

    // ── 3. Prove the token actually controls the claimed WABA + number ─────
    // The ids arrive from the browser, so they are untrusted input: we re-read
    // both from Meta with the token itself. A caller who posts someone else's
    // wabaId gets a Graph failure here rather than a hijacked connection.
    const waba = await this.trace(tenantId, 'META_WABA_LOOKUP', () =>
      this.explainAccessRefusal(() =>
        this.graph.getWaba(dto.wabaId, exchanged.accessToken),
      ),
    );
    const phone = await this.trace(tenantId, 'META_PHONE_NUMBER_LOOKUP', () =>
      this.explainAccessRefusal(() =>
        this.resolvePhoneNumber(
          dto.wabaId,
          dto.phoneNumberId,
          exchanged.accessToken,
        ),
      ),
    );

    // Reject a number already held by ANOTHER tenant before we subscribe the
    // webhook — otherwise we'd start routing its events with nowhere to put them.
    await this.assertPhoneNumberAvailable(tenantId, phone.id);
    // …and a WABA another clinic already holds (audit R3): templates, their
    // approvals, quality and the template cap live on the WABA at Meta.
    await this.assertWabaAvailable(this.accounts.manager, tenantId, waba.id);
    // Now that the number is known for certain, and before Meta is told to
    // route its events here.
    await this.assertNumberSlot(tenantId, phone.id);

    // ── 4. Route this WABA's events to the platform webhook ───────────────
    await this.trace(tenantId, 'META_WEBHOOK_SUBSCRIPTION', () =>
      this.explainAccessRefusal(() =>
        this.graph.subscribeAppToWaba(waba.id, exchanged.accessToken),
      ),
    );

    // ── 5. Persist under the authenticated tenant, encrypted ──────────────
    const onboardingType =
      dto.onboardingType ?? WHATSAPP_ONBOARDING_TYPE.STANDARD;
    const account = await this.persist(
      tenantId,
      dto,
      exchanged,
      debug,
      waba,
      phone,
      onboardingType,
    );

    this.stage(tenantId, 'META_WHATSAPP_CONNECTION_SAVED');
    this.logger.log(
      `Tenant ${tenantId} connected WhatsApp number ${phone.id} (waba=${waba.id}) via Embedded Signup ` +
        `(onboardingType=${onboardingType})`,
    );

    // ── 6. Registration (STANDARD) or sync (Coexistence) ────────────────
    // A Coexistence number is already live in the clinic's own WhatsApp
    // Business App and must NOT be registered; the stage marker keeps that
    // guarantee explicit, logged and testable.
    if (onboardingType === WHATSAPP_ONBOARDING_TYPE.COEXISTENCE) {
      this.stage(
        tenantId,
        'META_COEXISTENCE_PHONE_REGISTRATION_SKIPPED',
        `phone=${phone.id}`,
      );
      await this.verifyCoexistenceStatus(
        tenantId,
        account.id,
        phone.id,
        exchanged.accessToken,
      );
      await this.kickOffCoexistenceSync(tenantId, account.id);
    } else {
      await this.registerNumber(tenantId, account, exchanged.accessToken);
    }

    return account;
  }

  /**
   * Best-effort like the steps after it: the credential and webhook are valid
   * either way, and a failed registration stays visible on the account.
   */
  private async registerNumber(
    tenantId: string,
    account: WhatsappAccount,
    token: string,
  ): Promise<void> {
    try {
      const outcome = await this.registration.ensureRegistered(
        tenantId,
        account,
        token,
      );
      account.registration_status = outcome.registrationStatus;
      account.registration_error = outcome.registrationError;
    } catch (err) {
      this.logger.error(
        `META_PHONE_REGISTRATION_CHECK_FAILED tenant=${tenantId} phone=${account.phone_number_id}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Post-onboarding verification gate — Embedded Signup completing without a
   * frontend error is NOT proof Coexistence actually took effect. Reads
   * Meta's own `is_on_biz_app`/`platform_type` for the number and records it
   * on the account either way.
   *
   * Best-effort by design: Meta's state can lag briefly behind the dialog
   * closing, so a mismatch is logged loudly (and visible via
   * `WhatsappAccountService.connectionStatus`) rather than treated as a
   * reason to undo an otherwise-valid connection — the credential, WABA and
   * webhook subscription from steps 1-4 are already correct.
   */
  private async verifyCoexistenceStatus(
    tenantId: string,
    accountId: string,
    phoneNumberId: string,
    token: string,
  ): Promise<void> {
    try {
      const status = await this.trace(
        tenantId,
        'META_COEXISTENCE_STATUS_VERIFICATION',
        () => this.graph.getPhoneCoexistenceStatus(phoneNumberId, token),
      );
      const verified =
        status.isOnBizApp === true && status.platformType === 'CLOUD_API';
      if (verified) {
        this.stage(
          tenantId,
          'META_COEXISTENCE_VERIFIED',
          `phone=${phoneNumberId}`,
        );
      } else {
        this.logger.warn(
          `META_COEXISTENCE_VERIFICATION_MISMATCH tenant=${tenantId} phone=${phoneNumberId} ` +
            `isOnBizApp=${status.isOnBizApp ?? 'unknown'} platformType=${status.platformType ?? 'unknown'} — ` +
            'Meta has not confirmed Coexistence yet; the connection is kept, this is reported, not fatal.',
        );
      }
      await this.accounts.update(accountId, {
        is_on_biz_app: status.isOnBizApp ?? null,
        platform_type: status.platformType ?? null,
      });
    } catch (err) {
      // Never aborts onboarding over a verification READ failing — see docblock.
      this.logger.error(
        `META_COEXISTENCE_VERIFICATION_FAILED tenant=${tenantId} phone=${phoneNumberId}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Kicks off the state-sync → history sync pair on the background queue
   * (WhatsappCoexistenceSyncService owns the ordering/idempotency). Best-effort:
   * a failed enqueue must not undo a valid connection, mirroring the template
   * sync call in WhatsappOnboardingController#complete.
   */
  private async kickOffCoexistenceSync(
    tenantId: string,
    accountId: string,
  ): Promise<void> {
    try {
      await this.accounts.update(accountId, {
        coexistence_state_sync_status: COEXISTENCE_SYNC_STATUS.PENDING,
        coexistence_history_sync_status: COEXISTENCE_SYNC_STATUS.PENDING,
      });
      await this.queue.enqueueWhatsappCoexistenceSync({ tenantId, accountId });
    } catch (err) {
      this.logger.error(
        `META_COEXISTENCE_SYNC_ENQUEUE_FAILED tenant=${tenantId} account=${accountId}: ${(err as Error)?.message}`,
      );
    }
  }

  // ─────────────────────────── Stage diagnostics ─────────────────────────── //

  /**
   * Onboarding crosses five Meta round-trips, and until now a failure in any of
   * them surfaced as one indistinguishable 422 — which is exactly why a broken
   * WABA read went undiagnosed. These markers name the stage that failed.
   *
   * NEVER logged: the authorization code, the access token, the app secret. The
   * tenant id and Meta's own error code/type are the whole payload; Meta's
   * code/subcode is already recorded by MetaGraphClient.request().
   */
  private stage(tenantId: string, marker: string, detail?: string): void {
    this.logger.log(
      `${marker} tenant=${tenantId}${detail ? ` ${detail}` : ''}`,
    );
  }

  /** Runs one stage, emitting a `_STARTED` marker and a `_FAILED` one on throw. */
  private async trace<T>(
    tenantId: string,
    marker: string,
    run: () => Promise<T>,
  ): Promise<T> {
    this.stage(tenantId, `${marker}_STARTED`);
    try {
      return await run();
    } catch (err) {
      // `AppError.message` here is Meta's own rejection text, already stripped
      // of credentials by the client. Anything else is logged by type only.
      const reason =
        err instanceof AppError
          ? err.message
          : ((err as Error)?.name ?? 'unknown');
      this.logger.error(`${marker}_FAILED tenant=${tenantId} reason=${reason}`);
      throw err;
    }
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * WhatsApp journey audit, gap 14 — connecting a clinic's own number depends
   * on Meta (App Review advanced access + Business Verification). Until Meta
   * grants that, its Graph API refuses the clinic's WABA with an ACCESS error
   * (code 10 / 200, or 100 + subcode 33) that reads like a bad request. That
   * one family is turned into a clinic-facing explanation with a stable
   * `reason`; every other error passes through unchanged. Meta's code and
   * subcode are already logged by MetaGraphClient.
   */
  private async explainAccessRefusal<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      const ctx = (err as AppError)?.internalContext as
        | { metaCode?: number; metaSubcode?: number }
        | undefined;
      if (!(err instanceof AppError) || !isWabaAccessError(ctx)) throw err;
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Meta did not give ZiyaraTech access to this WhatsApp Business Account. Make sure you selected the ' +
          'account and number you own and shared them with ZiyaraTech. If you did, Meta has not yet approved ' +
          'ZiyaraTech to connect numbers for other businesses — contact ZiyaraTech support; nothing on your side ' +
          'is broken.',
        publicContext: { reason: META_SIGNUP_REFUSAL.ACCESS_NOT_GRANTED },
        internalContext: ctx,
      });
    }
  }

  /**
   * The security gate of the whole flow. A token that is valid but was issued
   * for a DIFFERENT app means someone is replaying a token from an app they
   * control — accepting it would attach their WABA to this tenant.
   */
  private assertTokenTrustworthy(debug: {
    appId: string;
    isValid: boolean;
    scopes: string[];
  }): void {
    if (!debug.isValid) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Meta reported this authorization as invalid. Please retry the connection.',
      });
    }

    if (debug.appId !== this.config.requireAppId()) {
      // Do not echo the foreign app id back to the caller.
      this.logger.error(
        'Embedded Signup rejected: token was issued for a different Meta app (possible replay).',
      );
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: 'This authorization was not issued for this platform.',
      });
    }

    const missing = REQUIRED_SCOPES.filter((s) => !debug.scopes.includes(s));
    if (missing.length > 0) {
      // Gap 14: Meta also withholds these when the platform's Meta app is not
      // yet approved for businesses outside its own roles — then accepting
      // again cannot help, so the message says so instead of only "retry".
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'The WhatsApp connection did not grant the permissions required to send and manage messages. ' +
          'Please redo the connection and accept all requested permissions. If you already did, Meta has not ' +
          'yet approved ZiyaraTech to connect numbers for your business — contact ZiyaraTech support.',
        publicContext: {
          missingScopes: missing,
          reason: META_SIGNUP_REFUSAL.PERMISSIONS_NOT_GRANTED,
        },
      });
    }
  }

  /**
   * Confirms the phone number exists on the WABA. When the client didn't name
   * one and the WABA has exactly one, we take it — but we never guess between
   * several, because picking the wrong number sends the clinic's messages from
   * the wrong identity.
   */
  private async resolvePhoneNumber(
    wabaId: string,
    requestedPhoneNumberId: string | undefined,
    token: string,
  ) {
    const numbers = await this.graph.listPhoneNumbers(wabaId, token);
    if (numbers.length === 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp Business Account has no phone number yet. Add and verify a number in Meta, then reconnect.',
      });
    }

    if (requestedPhoneNumberId) {
      const match = numbers.find((n) => n.id === requestedPhoneNumberId);
      if (!match) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'The selected phone number does not belong to the connected WhatsApp Business Account.',
        });
      }
      return match;
    }

    if (numbers.length > 1) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp Business Account has multiple phone numbers. Select which number to connect.',
        publicContext: {
          phoneNumbers: numbers.map((n) => ({
            id: n.id,
            displayPhoneNumber: n.displayPhoneNumber,
          })),
        },
      });
    }
    return numbers[0];
  }

  /**
   * Refuses (422) a signup that would add a number over the plan limit, BEFORE
   * Meta is asked to route the number's events here. A signup adds nothing when
   * it reconnects a number the clinic already holds, or fills a slot the clinic
   * already reserved (a row with no number yet, see `adoptableSlot`). Without a
   * phone number id the signup may still be such a reconnect, so it is only
   * refused here if the clinic holds no number at all; the second call, with the
   * id Meta returned, settles it. Advisory only: `persist` decides again under
   * the tenant lock, which is what makes the cap hold under concurrency.
   */
  private async assertNumberSlot(
    tenantId: string,
    phoneNumberId: string | undefined,
  ): Promise<void> {
    const mayReconnect = await this.accounts.exists({
      where: {
        tenant: { id: tenantId },
        phone_number_id: phoneNumberId ?? Not(IsNull()),
        deleted_at: IsNull(),
      },
    });
    if (mayReconnect) return;
    if (await this.adoptableSlot(this.accounts.manager, tenantId)) return;
    const held = await countResource(
      this.accounts.manager,
      tenantId,
      'whatsappNumbers',
    );
    await this.usage.assertResourceWithinLimit(
      tenantId,
      'whatsappNumbers',
      held,
    );
  }

  /**
   * The clinic's oldest live account row with no number attached yet: a slot
   * reserved through `POST /whatsapp/accounts` (connection PENDING). It already
   * counts against `max_whatsapp_numbers`, so the clinic's next NEW number fills
   * it instead of inserting a second row. Before this, a reserved slot used up a
   * one-number plan and the real number was then refused at "1/1".
   */
  private adoptableSlot(
    manager: EntityManager,
    tenantId: string,
  ): Promise<WhatsappAccount | null> {
    return manager.getRepository(WhatsappAccount).findOne({
      where: {
        tenant: { id: tenantId },
        phone_number_id: IsNull(),
        deleted_at: IsNull(),
      },
      relations: { branch: true },
      order: { created_at: 'ASC' },
    });
  }

  /** @see WhatsappAccountService.assertPhoneNumberUnclaimed — same invariant. */
  private async assertPhoneNumberAvailable(
    tenantId: string,
    phoneNumberId: string,
  ): Promise<void> {
    const existing = await this.accounts.findOne({
      where: { phone_number_id: phoneNumberId, deleted_at: IsNull() },
      relations: { tenant: true },
    });
    if (!existing) return;

    // Same tenant reconnecting the same number is the normal "re-auth" path.
    if (existing.tenant?.id === tenantId) return;

    // Never reveal WHICH tenant holds it — that leaks cross-tenant information.
    this.logger.warn(
      `Tenant ${tenantId} attempted to connect phone_number_id already held by another tenant`,
    );
    throw new AppError(ErrorCode.CONFLICT, {
      message:
        'This WhatsApp phone number is already connected to another account on this platform.',
    });
  }

  /**
   * One WABA, one clinic (policy approved 2026-12-13; audit R3). Templates are
   * owned by the WABA at Meta, not by the number, so a second clinic on the same
   * WABA would share — and could delete — the first clinic's templates, and both
   * would share one quality rating and one 250-template cap.
   *
   * Allowed: a WABA no other clinic holds, and a clinic that ALREADY holds a
   * live number on this WABA (re-auth / another number of its own). The latter
   * also keeps a pre-existing shared WABA working for its current clinics —
   * those are reported by `scripts/check-shared-wabas.sql`, never changed here.
   * Never reveals which clinic holds it.
   */
  private async assertWabaAvailable(
    manager: EntityManager,
    tenantId: string,
    wabaId: string,
  ): Promise<void> {
    const holders: Array<{ tenantId: string }> = await manager.query(
      `SELECT DISTINCT "tenantId" AS "tenantId"
         FROM whatsapp_accounts
        WHERE waba_id = $1 AND deleted_at IS NULL`,
      [wabaId],
    );
    if (holders.length === 0) return;
    if (holders.some((h) => h.tenantId === tenantId)) {
      if (holders.length > 1) {
        this.logger.warn(
          `Tenant ${tenantId} re-connected to WABA ${wabaId}, which is shared with ${holders.length - 1} other tenant(s) from before the one-WABA-one-clinic rule; see scripts/check-shared-wabas.sql`,
        );
      }
      return;
    }
    this.logger.warn(
      `Tenant ${tenantId} attempted to connect WABA ${wabaId}, already held by another tenant`,
    );
    throw new AppError(ErrorCode.CONFLICT, {
      message:
        'This WhatsApp Business Account is already connected to another clinic on ZiyaraTech. ' +
        'Each clinic must connect its own WhatsApp Business Account, because templates and their approvals belong to the account.',
      publicContext: { reason: 'WABA_HELD_BY_OTHER_CLINIC' },
    });
  }

  /**
   * Upserts the connection. Reconnecting the SAME number updates the existing
   * row (rotating the credential) rather than inserting a duplicate — the
   * partial unique index would reject the insert anyway, and clinics re-run
   * Embedded Signup routinely to refresh an expired token.
   */
  private async persist(
    tenantId: string,
    dto: CompleteEmbeddedSignupDto,
    exchanged: { accessToken: string; expiresInSeconds?: number },
    debug: { expiresAt?: number },
    waba: { id: string; ownerBusinessId?: string },
    phone: { id: string; displayPhoneNumber?: string; verifiedName?: string },
    onboardingType: string,
  ): Promise<WhatsappAccount> {
    // Everything below runs under the tenant's cap lock, and the question "does
    // this signup ADD a number?" is answered under it too: a reconnect or a
    // reserved slot adds nothing, a new number is counted and inserted while
    // every other signup or slot reservation of this clinic waits. Two
    // concurrent signups therefore cannot pass the cap together, and two for
    // the SAME new number cannot both insert (the second sees the first's row).
    let saved: WhatsappAccount;
    try {
      saved = await this.accounts.manager.transaction(async (manager) => {
        await this.usage.lockCountCaps(tenantId, manager);
        // Serialises every signup onto this WABA (whatever the clinic), then
        // re-checks under the lock: two clinics racing onto one WABA cannot
        // both pass. The tenant cap lock above does not cover this — it is
        // per clinic.
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `wa-waba:${waba.id}`,
        ]);
        await this.assertWabaAvailable(manager, tenantId, waba.id);
        const repo = manager.getRepository(WhatsappAccount);
        const existing = await repo.findOne({
          where: {
            phone_number_id: phone.id,
            tenant: { id: tenantId },
            deleted_at: IsNull(),
          },
        });
        const slot = existing
          ? null
          : await this.adoptableSlot(manager, tenantId);
        if (!existing && !slot) {
          const held = await countResource(
            manager,
            tenantId,
            'whatsappNumbers',
          );
          await this.usage.assertResourceWithinLimit(
            tenantId,
            'whatsappNumbers',
            held,
            1,
            manager,
          );
        }
        const target =
          existing ??
          slot ??
          repo.create({ tenant: { id: tenantId } as Tenant });
        this.fillConnection(target, {
          isNewNumber: !existing,
          fromSlot: !!slot,
          dto,
          exchanged,
          debug,
          waba,
          phone,
          onboardingType,
        });
        return repo.save(target);
      });
    } catch (err) {
      // The live-number unique index is the last word on a number another
      // clinic connected between `assertPhoneNumberAvailable` and this insert.
      if (isUniqueViolation(err)) {
        this.logger.warn(
          `Tenant ${tenantId} lost a race for a phone_number_id another tenant connected`,
        );
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'This WhatsApp phone number is already connected to another account on this platform.',
        });
      }
      throw err;
    }
    await this.ensureTenantHasDefault(tenantId, saved);
    return saved;
  }

  /**
   * Writes the verified Meta connection onto `account`: a reconnect of a number
   * the clinic holds, a reserved slot, or a new row. A new number starts
   * unsendable until registration confirms it; a reconnect keeps the
   * registration state it had.
   */
  private fillConnection(
    account: WhatsappAccount,
    c: {
      isNewNumber: boolean;
      fromSlot: boolean;
      dto: CompleteEmbeddedSignupDto;
      exchanged: { accessToken: string; expiresInSeconds?: number };
      debug: { expiresAt?: number };
      waba: { id: string; ownerBusinessId?: string };
      phone: { id: string; displayPhoneNumber?: string; verifiedName?: string };
      onboardingType: string;
    },
  ): void {
    const { dto, exchanged, debug, waba, phone, onboardingType } = c;

    account.provider = WHATSAPP_PROVIDER.META_CLOUD;
    account.mode = WHATSAPP_ACCOUNT_MODE.CUSTOM;
    account.onboarding_type = onboardingType;
    account.meta_business_id = waba.ownerBusinessId ?? dto.metaBusinessId;
    account.waba_id = waba.id;
    account.phone_number_id = phone.id;
    account.display_phone_number = phone.displayPhoneNumber;
    account.verified_name = phone.verifiedName;
    account.access_token = this.encryption.encrypt(exchanged.accessToken);
    // `null`, never `undefined`, for a non-expiring token: TypeORM skips
    // `undefined` on save, so a reconnect with a permanent System User token
    // would keep the OLD token's past expiry — the number would stay
    // "Token expired" (and unsendable) right after a successful reauthorize.
    account.token_expires_at =
      this.resolveExpiry(exchanged.expiresInSeconds, debug.expiresAt) ?? null;
    account.connection_status = WHATSAPP_CONNECTION_STATUS.CONNECTED;
    account.connected_at = new Date();
    account.is_active = true;
    if (onboardingType === WHATSAPP_ONBOARDING_TYPE.COEXISTENCE) {
      account.registration_status = null;
      account.registration_error = null;
    } else if (c.isNewNumber) {
      // Unsendable until step 6 confirms it. A reconnect keeps what it had.
      account.registration_status = WHATSAPP_REGISTRATION_STATUS.NOT_REGISTERED;
    }
    // `branch = null` ⇒ a tenant-level number usable by every branch. A filled
    // slot keeps the branch it was reserved for unless the signup names one.
    if (dto.branchId) account.branch = { id: dto.branchId } as Branch;
    else if (!c.fromSlot) account.branch = null;
  }

  /**
   * Meta reports expiry two ways and disagrees with itself: `expires_in` from
   * the exchange, `expires_at` from debug_token. Prefer the introspected value
   * (authoritative), fall back to the exchange, and treat absent/0 as
   * "long-lived System User token — does not expire" rather than inventing one.
   */
  private resolveExpiry(
    expiresInSeconds?: number,
    expiresAtUnix?: number,
  ): Date | undefined {
    if (expiresAtUnix && expiresAtUnix > 0)
      return new Date(expiresAtUnix * 1000);
    if (expiresInSeconds && expiresInSeconds > 0) {
      return new Date(Date.now() + expiresInSeconds * 1000);
    }
    return undefined;
  }

  /**
   * A tenant's first connected number becomes its default, so sending works
   * immediately after onboarding without a second "pick a default" step. Later
   * numbers never steal the default — that is an explicit operator choice
   * (WhatsappAccountService.setDefault).
   */
  private async ensureTenantHasDefault(
    tenantId: string,
    account: WhatsappAccount,
  ): Promise<void> {
    if (account.is_default) return;

    const hasDefault = await this.accounts.exists({
      where: {
        tenant: { id: tenantId },
        is_default: true,
        deleted_at: IsNull(),
        id: Not(account.id),
      },
    });
    if (hasDefault) return;

    account.is_default = true;
    await this.accounts.save(account);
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
}

/** Control characters and runs of whitespace become one space. */
function oneLine(text: string): string {
  return Array.from(text, (ch) => {
    const c = ch.charCodeAt(0);
    return c < 0x20 || c === 0x7f ? ' ' : ch;
  })
    .join('')
    .replace(/\s+/g, ' ');
}
