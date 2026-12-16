import { PLATFORM_TIME_ZONE } from '../scheduling/timezone.util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentStatus } from '../../entities/enums';
import type { PatientLinkRelationship } from '../../entities/Patients/PatientCustomerLink';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import {
  PatientCancellationService,
  type CancelBlockedReason,
} from '../patient-actions/patient-cancellation.service';
import { PatientRescheduleService } from '../patient-actions/patient-reschedule.service';
import { PaymentLinkService } from '../payments/payment-link.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { publicClinicLogoUrl } from '../tenant/tenant-logo.util';
import type { ReviewStatus } from '../../entities/CRM/CustomerReview';
import { reviewWindowState } from './patient-reviews.service';

/** Mirrors `AppointmentsService`'s terminal statuses — display only, like the action-link GET. */
const TERMINAL_STATUSES: readonly string[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

export const PATIENT_APPOINTMENTS_PAGE_MAX = 50;
const DEFAULT_PAGE = 20;

export type AppointmentScope = 'upcoming' | 'past';

/** `UNCLAIMED` — the appointment reached this account only through a shared (household) number. */
export type PortalBlockedReason = CancelBlockedReason | 'UNCLAIMED';

export type PortalSubject =
  | { type: 'SELF' }
  | { type: 'DEPENDENT'; dependentId: string; name: string | null }
  | { type: 'OTHER_ON_NUMBER' };

export interface PortalAppointment {
  id: string;
  clinic: { name: string; slug: string; logoUrl: string | null };
  branch: {
    name: string | null;
    city: { nameAr: string | null; nameEn: string | null } | null;
  };
  services: Array<{ name: string }>;
  doctor: { name: string | null; slug: string | null };
  startAt: string;
  endAt: string;
  timezone: string;
  status: string;
  paymentStatus: string;
  subject: PortalSubject;
  allowed: {
    cancel: boolean;
    reschedule: boolean;
    rebook: boolean;
    review: boolean;
  };
  blockedReason: PortalBlockedReason | null;
  /** The caller's own review of this visit (T061), if they wrote one. */
  review: { id: string; status: ReviewStatus } | null;
}

export interface PortalAppointmentDetail extends PortalAppointment {
  totalAmount: number | null;
  currency: string | null;
  payment: { linkUrl?: string };
}

/** Identity and display columns only — never notes, history or any clinical field. */
interface Row {
  id: string;
  tenantId: string;
  start_at: Date;
  end_at: Date;
  status: string;
  payment_status: string;
  total_amount: string | number | null;
  currency: string | null;
  timezone: string;
  clinic_name: string;
  clinic_slug: string;
  clinic_logo: string | null;
  branch_name: string | null;
  city_ar: string | null;
  city_en: string | null;
  doctor_name: string | null;
  doctor_slug: string | null;
  relationship: PatientLinkRelationship;
  dependent_id: string | null;
  dependent_name: string | null;
  link_id: string;
  completed_at: Date | null;
  /** Any review of this visit exists (one per appointment, whoever wrote it). */
  review_id: string | null;
  my_review_id: string | null;
  my_review_status: ReviewStatus | null;
}

/**
 * FR-F005 (T052): a dependant's clinic record reached through a portal booking may already hold
 * appointments made elsewhere (matched by their document); the guardian sees only those created
 * since the link — the link is written just before the booking that made it.
 */
const DEPENDENT_HISTORY_SQL = `(l."relationship" <> 'DEPENDENT' OR l."link_source" <> 'PORTAL_BOOKING' OR a."created_at" >= l."created_at")`;

const SELECT_FROM = `
  SELECT a."id", a."tenantId", a."start_at", a."end_at", a."status"::text AS "status",
         a."payment_status"::text AS "payment_status", a."total_amount", a."currency",
         COALESCE(b."timezone", a."booked_timezone", t."default_timezone", '${PLATFORM_TIME_ZONE}') AS "timezone",
         t."name" AS "clinic_name", t."slug" AS "clinic_slug", t."logo_url" AS "clinic_logo",
         b."name" AS "branch_name", ci."name_ar" AS "city_ar", ci."name_en" AS "city_en",
         u."full_name" AS "doctor_name", sp."public_slug" AS "doctor_slug",
         l."relationship", l."dependent_id", d."full_name" AS "dependent_name", l."id" AS "link_id",
         a."completed_at", rv."id" AS "review_id",
         CASE WHEN rv."patient_id" = $1 THEN rv."id" END AS "my_review_id",
         CASE WHEN rv."patient_id" = $1 THEN rv."status" END AS "my_review_status"
    FROM "patient_customer_links" l
    JOIN "appointments" a
      ON a."customerId" = l."customerId" AND a."tenantId" = l."tenantId" AND a."deleted_at" IS NULL
    JOIN "tenants" t ON t."id" = a."tenantId"
    LEFT JOIN "branches" b ON b."id" = a."branchId"
    LEFT JOIN "cities" ci ON ci."id" = b."city_id"
    LEFT JOIN "staff_profiles" sp ON sp."id" = a."staffId"
    LEFT JOIN "users" u ON u."id" = sp."user_id"
    LEFT JOIN "patient_dependents" d
      ON d."id" = l."dependent_id" AND d."patient_id" = l."patient_id" AND d."deleted_at" IS NULL
    LEFT JOIN "customer_reviews" rv ON rv."appointment_id" = a."id"
   WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL AND ${DEPENDENT_HISTORY_SQL}`;

/** An upcoming appointment has not ended and is not in a terminal state; everything else is past. */
const UPCOMING_SQL = `(a."end_at" > now() AND a."status"::text <> ALL($2::text[]))`;

/**
 * The four list queries, fixed text (no SQL is assembled per request): upcoming soonest first, past
 * newest first, each with or without the keyset cursor ($3, $4). The limit is the last parameter.
 */
const LIST_SQL = {
  upcoming: {
    first: `${SELECT_FROM} AND ${UPCOMING_SQL}
      ORDER BY a."start_at" ASC, a."id" ASC LIMIT $3`,
    after: `${SELECT_FROM} AND ${UPCOMING_SQL}
      AND (a."start_at", a."id") > ($3::timestamptz, $4::uuid)
      ORDER BY a."start_at" ASC, a."id" ASC LIMIT $5`,
  },
  past: {
    first: `${SELECT_FROM} AND NOT ${UPCOMING_SQL}
      ORDER BY a."start_at" DESC, a."id" DESC LIMIT $3`,
    after: `${SELECT_FROM} AND NOT ${UPCOMING_SQL}
      AND (a."start_at", a."id") < ($3::timestamptz, $4::uuid)
      ORDER BY a."start_at" DESC, a."id" DESC LIMIT $5`,
  },
} as const;

/**
 * Spec 022 (T050, T051) — the signed-in patient's appointments across every clinic
 * (contracts/patient-portal-api.md §Appointments).
 *
 * Every read and action resolves the appointment through a live `patient_customer_links` row of
 * this patient; the tenant is the link's. Anything else — another patient's appointment, an unknown
 * id, a revoked link — is the same 404. Cancel and reschedule delegate to the patient-action core
 * shared with the signed-link path (`cancelAsPatient`, `rescheduleAsPatient`), so the clinic's
 * opt-in, change window, audit and events are identical.
 *
 * A `SAME_PHONE_UNCLAIMED` link (`subject.type = OTHER_ON_NUMBER`) shows metadata only and allows no
 * action except claiming it.
 *
 * The whole surface is a 404 while `PATIENT_PORTAL_ENABLED` is off (and, through the patient
 * guard, while `PATIENT_OTP_ENABLED` is off).
 */
@Injectable()
export class PatientAppointmentsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    private readonly cancellation: PatientCancellationService,
    private readonly reschedule: PatientRescheduleService,
    private readonly paymentLinks: PaymentLinkService,
    private readonly config: ConfigService,
    private readonly access: AccessControlService,
  ) {}

  async list(
    me: PatientPrincipal,
    query: { scope?: AppointmentScope; cursor?: string; limit?: number },
  ): Promise<{ items: PortalAppointment[]; nextCursor: string | null }> {
    this.assertEnabled();
    const scope: AppointmentScope =
      query.scope === 'past' ? 'past' : 'upcoming';
    const limit = Math.min(
      Math.max(query.limit ?? DEFAULT_PAGE, 1),
      PATIENT_APPOINTMENTS_PAGE_MAX,
    );
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;

    // Upcoming: soonest first. Past: most recent first. Keyset on (start_at, id).
    const params: unknown[] = cursor
      ? [me.id, TERMINAL_STATUSES, cursor.startAt, cursor.id, limit + 1]
      : [me.id, TERMINAL_STATUSES, limit + 1];
    const rows: Row[] = await this.dataSource.query(
      LIST_SQL[scope][cursor ? 'after' : 'first'],
      params,
    );

    const page = rows.slice(0, limit);
    const services = await this.serviceNames(page.map((r) => r.id));
    const items = await Promise.all(
      page.map((r) => this.toItem(r, services.get(r.id) ?? [])),
    );
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              startAt: new Date(last.start_at).toISOString(),
              id: last.id,
            })
          : null,
    };
  }

  async get(
    me: PatientPrincipal,
    id: string,
  ): Promise<PortalAppointmentDetail> {
    this.assertEnabled();
    const row = await this.ownedRow(me, id);
    const services = await this.serviceNames([row.id]);
    const item = await this.toItem(row, services.get(row.id) ?? []);
    const unclaimed = row.relationship === 'SAME_PHONE_UNCLAIMED';

    // A pay link is offered only for the patient's own (or their dependant's) unpaid appointment.
    let linkUrl: string | undefined;
    if (!unclaimed && row.status === AppointmentStatus.PENDING_PAYMENT) {
      const [active] = await this.paymentLinks.findActiveForAppointment(
        row.tenantId,
        row.id,
      );
      linkUrl = active
        ? this.paymentLinks.payUrlFor(active.link_token)
        : undefined;
    }
    return {
      ...item,
      totalAmount:
        unclaimed || row.total_amount == null ? null : Number(row.total_amount),
      currency: unclaimed ? null : row.currency,
      payment: linkUrl ? { linkUrl } : {},
    };
  }

  async availability(
    me: PatientPrincipal,
    id: string,
    from: string,
    to: string,
  ) {
    this.assertEnabled();
    const { tenantId, appointment } = await this.actionable(me, id);
    return this.reschedule.getAvailability(tenantId, appointment, from, to);
  }

  async cancel(me: PatientPrincipal, id: string, reason?: string) {
    this.assertEnabled();
    const { tenantId, appointment } = await this.actionable(me, id);
    const cancelled = await this.cancellation.cancelAsPatient(
      tenantId,
      appointment,
      reason,
    );
    return { status: AppointmentStatus.CANCELLED, startAt: cancelled.start_at };
  }

  async rescheduleTo(me: PatientPrincipal, id: string, startAt: string) {
    this.assertEnabled();
    const { tenantId, appointment } = await this.actionable(me, id);
    try {
      const moved = await this.reschedule.rescheduleAsPatient(
        tenantId,
        appointment,
        startAt,
      );
      return {
        status: moved.status,
        startAt: moved.start_at,
        endAt: moved.end_at,
      };
    } catch (err) {
      // FR-R007 — a time taken (or a window that closed) meanwhile comes back with fresh times.
      if (err instanceof AppError && err.statusCode === HttpStatus.CONFLICT) {
        const fresh = await this.reschedule.refreshedAvailability(
          tenantId,
          appointment,
        );
        throw new AppError(err.code, {
          message: err.message,
          status: err.statusCode,
          publicContext: { ...err.publicContext, slots: fresh.slots },
        });
      }
      throw err;
    }
  }

  /**
   * Turns a `SAME_PHONE_UNCLAIMED` link into the patient's own record (`SELF`, only while the
   * account has no `SELF` link in that clinic) or into a family member's (`DEPENDENT`, one of this
   * patient's own dependants). Serialised per patient and clinic so two claims cannot both become
   * `SELF`.
   */
  async claim(me: PatientPrincipal, id: string, asDependentId?: string) {
    this.assertEnabled();
    const row = await this.ownedRow(me, id);
    if (row.relationship !== 'SAME_PHONE_UNCLAIMED') {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This appointment is already linked to your account',
        publicContext: { reason: 'ALREADY_CLAIMED' },
      });
    }

    await this.dataSource.transaction(async (em) => {
      await em.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `patient-claim:${me.id}:${row.tenantId}`,
      ]);
      if (asDependentId) {
        const [dependent] = await em.query(
          `SELECT 1 FROM "patient_dependents"
            WHERE "id" = $1 AND "patient_id" = $2 AND "deleted_at" IS NULL`,
          [asDependentId, me.id],
        );
        if (!dependent) throw notFound();
        const [, count] = (await em.query(
          `UPDATE "patient_customer_links"
              SET "relationship" = 'DEPENDENT', "dependent_id" = $3,
                  "link_source" = 'PATIENT_CLAIM', "verified_at" = now()
            WHERE "id" = $1 AND "patient_id" = $2
              AND "relationship" = 'SAME_PHONE_UNCLAIMED' AND "revoked_at" IS NULL`,
          [row.link_id, me.id, asDependentId],
        )) as [unknown, number];
        if (!count) throw claimConflict('ALREADY_CLAIMED');
        return;
      }
      const [self] = await em.query(
        `SELECT 1 FROM "patient_customer_links"
          WHERE "patient_id" = $1 AND "tenantId" = $2
            AND "relationship" = 'SELF' AND "revoked_at" IS NULL`,
        [me.id, row.tenantId],
      );
      if (self) throw claimConflict('SELF_ALREADY_LINKED');
      const [, count] = (await em.query(
        `UPDATE "patient_customer_links"
            SET "relationship" = 'SELF', "link_source" = 'PATIENT_CLAIM', "verified_at" = now()
          WHERE "id" = $1 AND "patient_id" = $2
            AND "relationship" = 'SAME_PHONE_UNCLAIMED' AND "revoked_at" IS NULL`,
        [row.link_id, me.id],
      )) as [unknown, number];
      if (!count) throw claimConflict('ALREADY_CLAIMED');
    });

    return this.get(me, id);
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true')
      throw notFound();
  }

  private async ownedRow(me: PatientPrincipal, id: string): Promise<Row> {
    if (!isUuid(id)) throw notFound();
    const [row]: Row[] = await this.dataSource.query(
      `${SELECT_FROM} AND a."id" = $2`,
      [me.id, id],
    );
    if (!row) throw notFound();
    return row;
  }

  /** The appointment entity, for an appointment this patient may act on (not merely see). */
  private async actionable(
    me: PatientPrincipal,
    id: string,
  ): Promise<{ tenantId: string; appointment: Appointment }> {
    const row = await this.ownedRow(me, id);
    if (row.relationship === 'SAME_PHONE_UNCLAIMED') {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: 'Claim this appointment before changing it',
        publicContext: { blockedReason: 'UNCLAIMED' },
      });
    }
    const appointment = await this.appointments.findOne({
      where: { id: row.id, tenant: { id: row.tenantId } },
      relations: {
        branch: true,
        staff: { user: true },
        services: { service: true },
      },
    });
    if (!appointment) throw notFound();
    return { tenantId: row.tenantId, appointment };
  }

  private async serviceNames(
    ids: string[],
  ): Promise<Map<string, Array<{ name: string }>>> {
    const out = new Map<string, Array<{ name: string }>>();
    if (ids.length === 0) return out;
    const rows: Array<{ appointmentId: string; name: string }> =
      await this.dataSource.query(
        `SELECT aps."appointmentId", s."name"
         FROM "appointment_services" aps
         JOIN "services" s ON s."id" = aps."serviceId"
        WHERE aps."appointmentId" = ANY($1::uuid[])
        ORDER BY s."name"`,
        [ids],
      );
    for (const r of rows) {
      const list = out.get(r.appointmentId) ?? [];
      list.push({ name: r.name });
      out.set(r.appointmentId, list);
    }
    return out;
  }

  private async toItem(
    row: Row,
    services: Array<{ name: string }>,
  ): Promise<PortalAppointment> {
    const { allowed, blockedReason } = await this.eligibility(row);
    return {
      id: row.id,
      clinic: {
        name: row.clinic_name,
        slug: row.clinic_slug,
        logoUrl: publicClinicLogoUrl(row.tenantId, row.clinic_logo),
      },
      branch: {
        name: row.branch_name,
        city:
          row.city_ar || row.city_en
            ? { nameAr: row.city_ar, nameEn: row.city_en }
            : null,
      },
      services,
      doctor: { name: row.doctor_name, slug: row.doctor_slug },
      startAt: new Date(row.start_at).toISOString(),
      endAt: new Date(row.end_at).toISOString(),
      timezone: row.timezone,
      status: row.status,
      paymentStatus: row.payment_status,
      subject: subjectOf(row),
      allowed,
      blockedReason,
      review: row.my_review_id
        ? { id: row.my_review_id, status: row.my_review_status! }
        : null,
    };
  }

  /**
   * Display only, from the same eligibility helpers as the signed-link GET. The write routes
   * re-check everything themselves. A past visit of the caller or their dependant can be booked again (T070; the rebook route re-checks). A completed visit of
   * the caller or their dependant can be reviewed once, for 90 days, when the clinic's plan
   * includes reviews (T061; the write route checks it all again).
   */
  private async eligibility(row: Row): Promise<{
    allowed: PortalAppointment['allowed'];
    blockedReason: PortalBlockedReason | null;
  }> {
    const none = {
      cancel: false,
      reschedule: false,
      rebook: false,
      review: false,
    };
    if (row.relationship === 'SAME_PHONE_UNCLAIMED') {
      return { allowed: none, blockedReason: 'UNCLAIMED' };
    }
    const startAt = new Date(row.start_at);
    if (TERMINAL_STATUSES.includes(row.status)) {
      return {
        allowed: { ...none, rebook: true, review: await this.canReview(row) },
        blockedReason: 'TERMINAL_STATE',
      };
    }
    if (startAt.getTime() <= Date.now()) {
      return { allowed: none, blockedReason: 'PAST' };
    }
    const appointment = {
      status: row.status as AppointmentStatus,
      start_at: startAt,
    };
    const [cancel, reschedule] = await Promise.all([
      this.cancellation.describeCancelEligibility(row.tenantId, appointment),
      this.reschedule.describeRescheduleEligibility(row.tenantId, appointment),
    ]);
    return {
      allowed: {
        ...none,
        cancel: cancel.allowed,
        reschedule: reschedule.allowed,
      },
      blockedReason: cancel.blockedReason ?? reschedule.blockedReason ?? null,
    };
  }
  private async canReview(row: Row): Promise<boolean> {
    if (row.review_id) return false;
    if (reviewWindowState(row) !== null) return false;
    const decision = await this.access.resolve(
      row.tenantId,
      FeatureKey.REVIEWS,
    );
    return decision.allowed;
  }
}

function subjectOf(row: Row): PortalSubject {
  if (row.relationship === 'DEPENDENT' && row.dependent_id) {
    return {
      type: 'DEPENDENT',
      dependentId: row.dependent_id,
      name: row.dependent_name,
    };
  }
  if (row.relationship === 'SAME_PHONE_UNCLAIMED')
    return { type: 'OTHER_ON_NUMBER' };
  return { type: 'SELF' };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function notFound(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, {
    message: 'Appointment not found',
  });
}

function claimConflict(
  reason: 'ALREADY_CLAIMED' | 'SELF_ALREADY_LINKED',
): AppError {
  return new AppError(ErrorCode.CONFLICT, {
    message:
      reason === 'SELF_ALREADY_LINKED'
        ? 'Your account already has its own record at this clinic'
        : 'This appointment is already linked to your account',
    publicContext: { reason },
  });
}

/** Opaque keyset cursor: base64url JSON of the last item's start and id. */
export function encodeCursor(c: { startAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([c.startAt, c.id])).toString('base64url');
}

export function decodeCursor(raw: string): { startAt: string; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      !Number.isNaN(Date.parse(parsed[0])) &&
      isUuid(parsed[1])
    ) {
      return { startAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw new AppError(ErrorCode.VALIDATION_ERROR, { message: 'Invalid cursor' });
}
