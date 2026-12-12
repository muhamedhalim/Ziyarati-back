import { Injectable, Logger } from '@nestjs/common';
import { isListingApprovalEnforced } from '../public-discovery/public-eligibility';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  ClinicMarketplaceListing,
  type ListingStatus,
} from '../../entities/SaaS-Core/ClinicMarketplaceListing';
import {
  ClinicMarketplaceListingEvent,
  type ListingEventAction,
} from '../../entities/SaaS-Core/ClinicMarketplaceListingEvent';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  MarketplaceListingDecidedEvent,
  MarketplaceListingSubmittedEvent,
  type MarketplaceListingDecision,
} from '../../events/marketplace-listing.events';
import { EmailService } from '../email/email.service';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
  type PlatformAdminAuditAction,
} from '../platform/platform-admin-audit.service';
import {
  ListingReadinessService,
  type ReadinessResult,
} from './listing-readiness.service';
import type {
  ListingNoteDto,
  ListingQueryDto,
  ListingReasonDto,
  ListingRequestChangesDto,
  UpdateListingDto,
} from './dto/listing.dto';
import { coverVersion, isStoredCoverKey } from './listing-cover.util';

/** A platform decision on a listing (contract `marketplace-listing.md` §Platform routes). */
type Decision =
  | 'approve'
  | 'reject'
  | 'request-changes'
  | 'suspend'
  | 'reinstate';

interface DecisionRule {
  /** Status → status after the decision. A status missing here is an illegal transition. */
  from: Partial<Record<ListingStatus, ListingStatus>>;
  action: ListingEventAction;
  notify: MarketplaceListingDecision;
  audit: PlatformAdminAuditAction;
}

/**
 * The state machine of data-model.md §6, as data. Two rows are deliberate:
 *  - `request-changes` on an APPROVED listing keeps it APPROVED (still public) and only flags it
 *    `needs_recheck` with the requested items (research Q9). To hide a clinic the admin suspends it.
 *  - `approve` on an APPROVED listing that `needs_recheck` clears the flag (the admin re-checked the
 *    edited profile); on an APPROVED listing that does not need it, it is an illegal transition.
 */
const DECISIONS: Record<Decision, DecisionRule> = {
  approve: {
    from: { PENDING_REVIEW: 'APPROVED' },
    action: 'APPROVED',
    notify: 'APPROVED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_APPROVE,
  },
  reject: {
    from: { PENDING_REVIEW: 'REJECTED' },
    action: 'REJECTED',
    notify: 'REJECTED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_REJECT,
  },
  'request-changes': {
    from: { PENDING_REVIEW: 'CHANGES_REQUESTED', APPROVED: 'APPROVED' },
    action: 'CHANGES_REQUESTED',
    notify: 'CHANGES_REQUESTED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_REQUEST_CHANGES,
  },
  suspend: {
    from: { APPROVED: 'SUSPENDED' },
    action: 'SUSPENDED',
    notify: 'SUSPENDED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_SUSPEND,
  },
  reinstate: {
    from: { SUSPENDED: 'APPROVED' },
    action: 'REINSTATED',
    notify: 'REINSTATED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_REINSTATE,
  },
};

/** The clinic may (re)submit from these. */
const SUBMITTABLE: ReadonlySet<ListingStatus> = new Set([
  'DRAFT',
  'CHANGES_REQUESTED',
  'REJECTED',
]);

const HISTORY_LIMIT = 50;

type DecisionInput =
  | { decision: 'approve' | 'reinstate'; dto: ListingNoteDto }
  | { decision: 'reject' | 'suspend'; dto: ListingReasonDto }
  | { decision: 'request-changes'; dto: ListingRequestChangesDto };

/**
 * Spec 022 (T033, FR-L001..L005) — the clinic's ZiyaraBooking marketplace listing.
 *
 * Every write runs in one transaction that locks the listing row (`FOR UPDATE`), checks the optional
 * optimistic `version`, applies the state machine, appends a `clinic_marketplace_listing_events`
 * row and — for platform decisions — a mandatory `audit_logs` row in the same transaction.
 * Notifications (in-app via the internal catalog, plus an email to the clinic owner on decisions)
 * go out only after commit and never fail the request.
 *
 * The listing never changes `tenants.approval_status`, the subscription or `public_booking_enabled`:
 * it is the independent fourth axis the public gate (`clinicIsMarketplaceApproved`) reads.
 */
@Injectable()
export class MarketplaceListingService {
  private readonly logger = new Logger(MarketplaceListingService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly readiness: ListingReadinessService,
    private readonly audit: PlatformAdminAuditService,
    private readonly email: EmailService,
    private readonly events: EventEmitter2,
  ) {}

  // ── Clinic side ───────────────────────────────────────────────────────────────────────────

  async getMine(tenantId: string) {
    const listing = await this.ensure(this.dataSource.manager, tenantId);
    const [readiness, history] = await Promise.all([
      this.readiness.evaluate(tenantId),
      this.history(tenantId),
    ]);
    return this.clinicView(listing, readiness, history);
  }

  /**
   * Edits the description. Allowed in every status; on an APPROVED listing the clinic stays public
   * and the listing is flagged `needs_recheck` for the admin queue (research Q9).
   */
  async updateMine(tenantId: string, dto: UpdateListingDto) {
    await this.dataSource.transaction(async (m) => {
      const listing = await this.lockOrCreate(m, tenantId);
      this.assertVersion(listing, dto.version);
      const next = {
        description_ar:
          dto.descriptionAr === undefined
            ? listing.description_ar
            : dto.descriptionAr || null,
        description_en:
          dto.descriptionEn === undefined
            ? listing.description_en
            : dto.descriptionEn || null,
      };
      const changed =
        next.description_ar !== listing.description_ar ||
        next.description_en !== listing.description_en;
      if (!changed) return;
      Object.assign(listing, next);
      if (listing.status === 'APPROVED') listing.needs_recheck = true;
      await m.save(listing);
    });
    return this.getMine(tenantId);
  }

  /**
   * Points the listing at a new cover object (or none) and returns the key it replaced, for the caller
   * to delete once this has committed (`ListingCoverService`). Same rules as a description edit: any
   * status, optimistic `version`, and an APPROVED listing stays public but is flagged for re-check.
   */
  async replaceCoverKey(
    tenantId: string,
    key: string | null,
    version?: number,
  ): Promise<string | null> {
    return this.dataSource.transaction(async (m) => {
      const listing = await this.lockOrCreate(m, tenantId);
      this.assertVersion(listing, version);
      const previous = isStoredCoverKey(listing.cover_storage_key, tenantId)
        ? listing.cover_storage_key
        : null;
      if (listing.cover_storage_key === key) return null;
      listing.cover_storage_key = key;
      if (listing.status === 'APPROVED') listing.needs_recheck = true;
      await m.save(listing);
      return previous;
    });
  }

  /** The clinic's own stored cover, for the dashboard preview stream. Null when there is none. */
  async coverKey(tenantId: string): Promise<string | null> {
    const listing = await this.dataSource.manager.findOne(
      ClinicMarketplaceListing,
      {
        where: { tenant_id: tenantId },
        select: { id: true, cover_storage_key: true },
      },
    );
    return isStoredCoverKey(listing?.cover_storage_key, tenantId)
      ? listing!.cover_storage_key
      : null;
  }

  /** DRAFT / CHANGES_REQUESTED / REJECTED → PENDING_REVIEW, only when every requirement is met. */
  async submit(
    tenantId: string,
    actorUserId: string | null,
    dto: { version?: number } = {},
  ) {
    const result = await this.dataSource.transaction(async (m) => {
      const listing = await this.lockOrCreate(m, tenantId);
      this.assertVersion(listing, dto.version);
      if (!SUBMITTABLE.has(listing.status)) {
        throw new AppError(ErrorCode.INVALID_TRANSITION, {
          publicContext: { status: listing.status, action: 'submit' },
        });
      }
      const readiness = await this.readiness.evaluate(tenantId, m);
      if (!readiness.ready) {
        throw new AppError(ErrorCode.LISTING_NOT_READY, {
          publicContext: { unmet: readiness.unmet },
        });
      }
      const from = listing.status;
      listing.status = 'PENDING_REVIEW';
      listing.submitted_at = new Date();
      listing.readiness_snapshot = readiness.items;
      listing.needs_recheck = false;
      await m.save(listing);
      const event = await this.appendEvent(
        m,
        tenantId,
        'SUBMITTED',
        from,
        'PENDING_REVIEW',
        null,
        actorUserId,
      );
      const tenant = await m.findOne(Tenant, {
        where: { id: tenantId },
        select: { id: true, name: true },
      });
      return { eventId: event.id, clinicName: tenant?.name ?? '' };
    });
    this.emit(
      MarketplaceListingSubmittedEvent.eventName,
      new MarketplaceListingSubmittedEvent(
        tenantId,
        result.clinicName,
        actorUserId,
        result.eventId,
      ),
    );
    return this.getMine(tenantId);
  }

  // ── Platform side (super admin) ───────────────────────────────────────────────────────────

  async list(query: ListingQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: string[] = ['t.deleted_at IS NULL'];
    const params: unknown[] = [];
    if (query.status) {
      params.push(query.status);
      // A clinic with no row yet is a DRAFT.
      where.push(`COALESCE(l.status, 'DRAFT') = $${params.length}`);
    }
    if (query.needsRecheck !== undefined) {
      params.push(query.needsRecheck);
      where.push(`COALESCE(l.needs_recheck, false) = $${params.length}`);
    }
    if (query.search) {
      // LIKE wildcards in the search are matched literally.
      const literal = query.search
        .toLowerCase()
        .replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${literal}%`);
      where.push(
        `(lower(t.name) LIKE $${params.length} ESCAPE '\\' OR lower(t.slug) LIKE $${params.length} ESCAPE '\\')`,
      );
    }
    const from = `FROM tenants t LEFT JOIN clinic_marketplace_listings l ON l.tenant_id = t.id
                  WHERE ${where.join(' AND ')}`;
    const [rows, count] = await Promise.all([
      this.dataSource.query(
        `SELECT t.id AS tenant_id, t.name, t.slug, t.approval_status, t.is_active,
                COALESCE(l.status, 'DRAFT') AS status, l.submitted_at, l.decided_at,
                COALESCE(l.needs_recheck, false) AS needs_recheck, l.readiness_snapshot, l.version,
                COALESCE(l.updated_at, t.created_at) AS updated_at
           ${from}
          ORDER BY (COALESCE(l.status, 'DRAFT') = 'PENDING_REVIEW') DESC,
                   COALESCE(l.needs_recheck, false) DESC,
                   COALESCE(l.submitted_at, l.updated_at, t.created_at) DESC, t.id
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page - 1) * limit],
      ),
      this.dataSource.query(`SELECT count(*)::int AS total ${from}`, params),
    ]);
    return {
      data: (rows as Array<Record<string, unknown>>).map((r) => {
        const snapshot =
          (r.readiness_snapshot as Array<{ met: boolean }> | null) ?? null;
        return {
          tenantId: r.tenant_id as string,
          clinicName: r.name as string,
          slug: (r.slug as string) ?? null,
          status: r.status as ListingStatus,
          needsRecheck: r.needs_recheck === true,
          submittedAt: iso(r.submitted_at),
          decidedAt: iso(r.decided_at),
          updatedAt: iso(r.updated_at),
          version: (r.version as number) ?? null,
          // As recorded at submission — the queue does not recompute 11 checks per row.
          readinessSummary: snapshot
            ? {
                total: snapshot.length,
                met: snapshot.filter((i) => i.met).length,
              }
            : null,
          tenantApprovalStatus: r.approval_status as string,
          tenantActive: r.is_active === true,
        };
      }),
      meta: { page, limit, total: (count[0]?.total as number) ?? 0 },
    };
  }

  async detail(tenantId: string) {
    const tenant = await this.dataSource.manager.findOne(Tenant, {
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        slug: true,
        approval_status: true,
        is_active: true,
        logo_url: true,
        contact_email: true,
        contact_phone: true,
      },
    });
    if (!tenant) throw new AppError(ErrorCode.TENANT_NOT_FOUND);
    const listing = await this.ensure(this.dataSource.manager, tenantId);
    const [readiness, history, context] = await Promise.all([
      this.readiness.evaluate(tenantId),
      this.history(tenantId),
      this.dataSource.query(
        `SELECT COALESCE(ts.public_booking_enabled, false) AS booking_enabled,
                EXISTS (SELECT 1 FROM public_discovery_locked pdl WHERE pdl.tenant_id = $1) AS locked
           FROM tenants t LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
          WHERE t.id = $1`,
        [tenantId],
      ),
    ]);
    return {
      ...this.clinicView(listing, readiness, history),
      clinic: {
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug ?? null,
        hasLogo: !!tenant.logo_url,
        // Internal contact: the platform corresponds with the clinic. Never public.
        contactEmail: tenant.contact_email ?? null,
        contactPhone: tenant.contact_phone ?? null,
      },
      // Read-only context: the other three axes a clinic must also pass to be offered publicly.
      context: {
        tenantApprovalStatus: tenant.approval_status,
        tenantActive: tenant.is_active,
        platformAccess: context[0]?.locked !== true,
        publicBookingEnabled: context[0]?.booking_enabled === true,
      },
      readinessAtSubmission: listing.readiness_snapshot,
      submittedAt: iso(listing.submitted_at),
      decidedAt: iso(listing.decided_at),
    };
  }

  async decide(tenantId: string, actorUserId: string, input: DecisionInput) {
    const rule = DECISIONS[input.decision];
    const outcome = await this.dataSource.transaction(async (m) => {
      const exists = await m.exists(Tenant, { where: { id: tenantId } });
      if (!exists) throw new AppError(ErrorCode.TENANT_NOT_FOUND);
      const listing = await this.lockOrCreate(m, tenantId);
      this.assertVersion(listing, input.dto.version);
      const from = listing.status;

      // Approving an APPROVED listing that was flagged for re-check clears the flag.
      const recheck =
        input.decision === 'approve' &&
        from === 'APPROVED' &&
        listing.needs_recheck;
      const to = recheck ? 'APPROVED' : rule.from[from];
      if (!to) {
        throw new AppError(ErrorCode.INVALID_TRANSITION, {
          publicContext: { status: from, action: input.decision },
        });
      }

      let readinessItems = listing.readiness_snapshot;
      if (input.decision === 'approve' && !recheck) {
        const readiness = await this.readiness.evaluate(tenantId, m);
        if (!readiness.ready) {
          throw new AppError(ErrorCode.LISTING_NOT_READY, {
            publicContext: { unmet: readiness.unmet },
          });
        }
        readinessItems = readiness.items;
      }

      const reason = reasonOf(input);
      listing.status = to;
      listing.decided_at = new Date();
      listing.decided_by = actorUserId;
      listing.decision_reason = reason;
      listing.readiness_snapshot = readinessItems;
      if (input.decision === 'request-changes') {
        listing.requested_items = input.dto.items;
        listing.needs_recheck = to === 'APPROVED';
      } else if (to === 'APPROVED') {
        listing.requested_items = null;
        listing.needs_recheck = false;
      }
      await m.save(listing);

      const event = await this.appendEvent(
        m,
        tenantId,
        rule.action,
        from,
        to,
        reason,
        actorUserId,
      );
      await this.audit.record(
        {
          action: recheck
            ? PLATFORM_ADMIN_AUDIT_ACTION.MARKETPLACE_LISTING_RECHECK_CLEARED
            : rule.audit,
          userId: actorUserId,
          entityType: 'ClinicMarketplaceListing',
          entityId: listing.id,
          tenantId,
          before: { status: from },
          after: {
            status: to,
            reason,
            ...(input.decision === 'request-changes'
              ? { requestedItems: input.dto.items }
              : {}),
          },
        },
        m,
      );
      return { eventId: event.id, recheck };
    });

    // A cleared re-check is internal bookkeeping: the clinic was never told anything changed.
    if (!outcome.recheck)
      await this.notifyDecision(
        tenantId,
        rule.notify,
        reasonOf(input),
        actorUserId,
        outcome.eventId,
      );
    return this.detail(tenantId);
  }

  // ── Internals ─────────────────────────────────────────────────────────────────────────────

  /** The row for a clinic registered after the grandfather migration is created on first use. */
  private async ensure(
    m: EntityManager,
    tenantId: string,
  ): Promise<ClinicMarketplaceListing> {
    await m.query(
      `INSERT INTO clinic_marketplace_listings (tenant_id, status) VALUES ($1, 'DRAFT')
       ON CONFLICT (tenant_id) DO NOTHING`,
      [tenantId],
    );
    return m.findOneOrFail(ClinicMarketplaceListing, {
      where: { tenant_id: tenantId },
    });
  }

  private async lockOrCreate(
    m: EntityManager,
    tenantId: string,
  ): Promise<ClinicMarketplaceListing> {
    await this.ensure(m, tenantId);
    return m.findOneOrFail(ClinicMarketplaceListing, {
      where: { tenant_id: tenantId },
      lock: {
        mode: 'pessimistic_write',
        tables: ['clinic_marketplace_listings'],
      },
    });
  }

  private assertVersion(
    listing: ClinicMarketplaceListing,
    version: number | undefined,
  ): void {
    if (version !== undefined && version !== listing.version) {
      throw new AppError(ErrorCode.STALE_LISTING, {
        publicContext: { version: listing.version },
      });
    }
  }

  private async appendEvent(
    m: EntityManager,
    tenantId: string,
    action: ListingEventAction,
    from: ListingStatus | null,
    to: ListingStatus,
    reason: string | null,
    actedBy: string | null,
  ): Promise<ClinicMarketplaceListingEvent> {
    return m.save(
      m.create(ClinicMarketplaceListingEvent, {
        tenant_id: tenantId,
        action,
        from_status: from,
        to_status: to,
        reason,
        acted_by: actedBy,
      }),
    );
  }

  private async history(tenantId: string) {
    const events = await this.dataSource.manager.find(
      ClinicMarketplaceListingEvent,
      {
        where: { tenant_id: tenantId },
        order: { created_at: 'DESC' },
        take: HISTORY_LIMIT,
      },
    );
    return events.map((e) => ({
      action: e.action,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      reason: e.reason,
      at: e.created_at.toISOString(),
    }));
  }

  private clinicView(
    listing: ClinicMarketplaceListing,
    readiness: ReadinessResult,
    history: Awaited<ReturnType<MarketplaceListingService['history']>>,
  ) {
    return {
      status: listing.status,
      version: listing.version,
      descriptionAr: listing.description_ar,
      descriptionEn: listing.description_en,
      // The bucket is private and an unapproved clinic has no public URL: the dashboard streams the
      // cover through `GET /marketplace-listing/me/cover` (or the platform route) and keys its cache
      // on this version, which changes on every upload.
      coverVersion: isStoredCoverKey(
        listing.cover_storage_key,
        listing.tenant_id,
      )
        ? coverVersion(listing.cover_storage_key)
        : null,
      readiness: readiness.items,
      ready: readiness.ready,
      decisionReason: listing.decision_reason,
      requestedItems: listing.requested_items ?? [],
      needsRecheck: listing.needs_recheck,
      // Settings audit 2026-12-11 (T-05): whether this platform actually hides a
      // clinic from ZiyaraBooking until its listing is APPROVED
      // (`MARKETPLACE_LISTING_APPROVAL_ENFORCED`). Off = an unapproved clinic
      // with online booking on is already listed (only the description and
      // cover wait for approval), and the dashboard must say so.
      approvalEnforced: isListingApprovalEnforced(),
      history,
    };
  }

  private async notifyDecision(
    tenantId: string,
    decision: MarketplaceListingDecision,
    reason: string | null,
    actorUserId: string,
    eventId: string,
  ): Promise<void> {
    this.emit(
      MarketplaceListingDecidedEvent.eventName,
      new MarketplaceListingDecidedEvent(
        tenantId,
        decision,
        reason,
        actorUserId,
        eventId,
      ),
    );
    try {
      const tenant = await this.dataSource.manager.findOne(Tenant, {
        where: { id: tenantId },
        select: { id: true, name: true, contact_email: true },
      });
      const settings: Array<{ default_language: string | null }> =
        await this.dataSource.query(
          `SELECT default_language FROM tenant_settings WHERE tenant_id = $1`,
          [tenantId],
        );
      if (!tenant?.contact_email) return;
      await this.email.send({
        to: tenant.contact_email,
        template: 'marketplace_listing_decision',
        variables: { name: tenant.name, decision, reason: reason ?? '' },
        locale: settings[0]?.default_language === 'ar' ? 'ar' : 'en',
        tenantId,
        idempotencyKey: `marketplace_listing_decision:${eventId}`,
      });
    } catch (err) {
      this.logger.warn({
        event: 'marketplace_listing.decision_email_failed',
        message: (err as Error).message,
        tenantId,
      });
    }
  }

  /** In-process listeners run synchronously; a failing one must not fail the committed request. */
  private emit(name: string, payload: unknown): void {
    try {
      this.events.emit(name, payload);
    } catch (err) {
      this.logger.warn({
        event: 'marketplace_listing.emit_failed',
        name,
        message: (err as Error).message,
      });
    }
  }
}

function reasonOf(input: DecisionInput): string | null {
  switch (input.decision) {
    case 'reject':
    case 'suspend':
      return input.dto.reason;
    case 'request-changes':
      return input.dto.note;
    default:
      return input.dto.note || null;
  }
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
