import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { AppointmentStatus } from '../../entities/enums';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PublicBookingFlowService } from '../public-booking/public-booking-flow.service';
import { clinicCurrencyOrDefault } from '../tenant/tenant-locale.defaults';
import type { GuestBookingSession } from './patient-booking.service';

/** Terminal statuses — the visits that can be booked again (display rule shared with the list). */
export const REBOOKABLE_STATUSES: readonly string[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

export type RebookChange = 'PRICE' | 'DOCTOR_UNAVAILABLE' | 'SERVICE_REMOVED';
export type NotRebookableReason =
  | 'STILL_UPCOMING'
  | 'CLINIC_UNLISTED'
  | 'BRANCH_INACTIVE'
  | 'SERVICE_INACTIVE'
  | 'NO_DOCTOR_AVAILABLE';

export interface RebookSelection {
  clinic: { name: string; slug: string };
  branch: { name: string | null };
  services: Array<{
    id: string;
    name: string;
    price: number | null;
    /** The currency the clinic charges bookings in (the same rule booking applies). */
    currency: string;
  }>;
  doctor: { name: string | null; slug: string | null } | null;
  doctorMode: 'SPECIFIC' | 'ANY';
}

export interface RebookResult {
  selection: RebookSelection;
  changed: RebookChange[];
}

/**
 * The caller's own visit: reached only through a live SELF or DEPENDENT link, with the dependant
 * history rule (FR-F005) every other portal read applies. A household number's unclaimed record is
 * not the caller's visit and cannot be rebooked.
 */
const OWNED_VISIT_SQL = `
  SELECT a."id", a."tenantId", a."status"::text AS "status", a."staffId", a."branchId"
    FROM "patient_customer_links" l
    JOIN "appointments" a
      ON a."customerId" = l."customerId" AND a."tenantId" = l."tenantId" AND a."deleted_at" IS NULL
   WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL
     AND l."relationship" IN ('SELF', 'DEPENDENT')
     AND (l."relationship" <> 'DEPENDENT' OR l."link_source" <> 'PORTAL_BOOKING' OR a."created_at" >= l."created_at")
     AND a."id" = $2
   LIMIT 1`;

interface OwnedVisit {
  id: string;
  tenantId: string;
  status: string;
  staffId: string | null;
  branchId: string | null;
}

/**
 * Spec 022 (T070, contract `public-booking-v2.md` §4) — one-click rebook.
 *
 * Starts a NEW booking from a past visit: the clinic, branch, services and doctor are written into
 * the caller's booking session through the same step-by-step selection calls the booking sheet
 * uses, so every rule (listing gate, branch offers the service, doctor performs the services) is
 * the one the booking itself applies. Nothing is copied from the visit but those choices: not the
 * time, not the price (the current one is read), not the notes. The patient then picks a slot and
 * confirms as usual; the confirm re-validates everything again.
 *
 * What changed since the visit is reported (`changed`) so the app can say so before the slot step.
 */
@Injectable()
export class RebookService {
  private readonly logger = new Logger(RebookService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly flow: PublicBookingFlowService,
  ) {}

  async rebook(
    me: PatientPrincipal,
    session: GuestBookingSession,
    appointmentId: string,
  ): Promise<RebookResult> {
    const visit = await this.ownedVisit(me.id, appointmentId);
    if (!REBOOKABLE_STATUSES.includes(visit.status)) {
      throw this.notRebookable(['STILL_UPCOMING']);
    }
    if (!visit.branchId) throw this.notRebookable(['BRANCH_INACTIVE']);

    const {
      tenantId: guestTenant,
      conversationId,
      principal,
    } = {
      tenantId: session.principal.tenantId,
      conversationId: session.conversationId,
      principal: session.principal,
    };

    // The clinic and branch must still be bookable. Both calls fail the same uniform way an unknown
    // id does; here the visitor already knows the clinic, so the reason can be named.
    await this.flow
      .selectClinic(guestTenant, conversationId, principal, visit.tenantId)
      .catch(() => {
        throw this.notRebookable(['CLINIC_UNLISTED']);
      });
    await this.flow
      .selectBranch(guestTenant, conversationId, principal, visit.branchId)
      .catch(() => {
        throw this.notRebookable(['BRANCH_INACTIVE']);
      });

    const changed = new Set<RebookChange>();

    // Services: what the visit had, still offered at this branch, at today's price.
    const lines = await this.visitServices(visit.id);
    const offered: Array<{ id: string; name: string; price: number | null }> =
      await this.flow.listServices(guestTenant, conversationId, principal);
    const offeredById = new Map(offered.map((s) => [s.id, s]));
    const kept = lines.filter((l) => offeredById.has(l.serviceId));
    if (kept.length === 0) throw this.notRebookable(['SERVICE_INACTIVE']);
    if (kept.length < lines.length) changed.add('SERVICE_REMOVED');
    const priceChanged = kept.some((l) => {
      const now = offeredById.get(l.serviceId)?.price ?? null;
      return now !== null && l.price !== null && now !== l.price;
    });
    if (priceChanged) changed.add('PRICE');
    await this.flow.selectService(
      guestTenant,
      conversationId,
      principal,
      kept.map((l) => l.serviceId),
    );

    // Doctor: the same one when they still perform these services here, else any available one.
    const doctors = await this.flow.listDoctors(
      guestTenant,
      conversationId,
      principal,
    );
    let doctorMode: 'SPECIFIC' | 'ANY' = 'SPECIFIC';
    if (visit.staffId && doctors.some((d) => d.id === visit.staffId)) {
      await this.flow.selectDoctor(
        guestTenant,
        conversationId,
        principal,
        visit.staffId,
      );
    } else if (doctors.length > 0) {
      doctorMode = 'ANY';
      if (visit.staffId) changed.add('DOCTOR_UNAVAILABLE');
      await this.flow.selectAnyDoctor(guestTenant, conversationId, principal);
    } else {
      throw this.notRebookable(['NO_DOCTOR_AVAILABLE']);
    }

    const selection = await this.describe(
      visit,
      kept.map((l) => offeredById.get(l.serviceId)!),
      doctorMode,
    );
    this.logger.log({
      event: 'patient.rebook.prepared',
      tenantId: visit.tenantId,
      changed: [...changed],
    });
    return { selection, changed: [...changed] };
  }

  private async ownedVisit(
    patientId: string,
    appointmentId: string,
  ): Promise<OwnedVisit> {
    // A malformed id is the same 404 as a foreign one.
    if (!/^[0-9a-f-]{36}$/i.test(appointmentId)) throw this.notFound();
    const rows: OwnedVisit[] = await this.dataSource.query(OWNED_VISIT_SQL, [
      patientId,
      appointmentId,
    ]);
    if (!rows[0]) throw this.notFound();
    return rows[0];
  }

  private async visitServices(
    appointmentId: string,
  ): Promise<Array<{ serviceId: string; price: number | null }>> {
    const rows: Array<{ serviceId: string; price: string | null }> =
      await this.dataSource.query(
        `SELECT aps."serviceId", aps."price"
           FROM "appointment_services" aps
          WHERE aps."appointmentId" = $1
          ORDER BY aps."id"`,
        [appointmentId],
      );
    return rows.map((r) => ({
      serviceId: r.serviceId,
      price: r.price == null ? null : Number(r.price),
    }));
  }

  private async describe(
    visit: OwnedVisit,
    services: Array<{ id: string; name: string; price: number | null }>,
    doctorMode: 'SPECIFIC' | 'ANY',
  ): Promise<RebookSelection> {
    const [clinic]: Array<{
      name: string;
      slug: string;
      currency: string | null;
    }> = await this.dataSource.query(
      `SELECT t."name", t."slug", ts."currency"
         FROM "tenants" t
         LEFT JOIN "tenant_settings" ts ON ts."tenant_id" = t."id"
        WHERE t."id" = $1`,
      [visit.tenantId],
    );
    const currency = clinicCurrencyOrDefault(clinic?.currency);
    const [branch]: Array<{ name: string | null }> =
      await this.dataSource.query(
        `SELECT b."name" FROM "branches" b WHERE b."id" = $1`,
        [visit.branchId],
      );
    let doctor: RebookSelection['doctor'] = null;
    if (doctorMode === 'SPECIFIC' && visit.staffId) {
      const [d]: Array<{ name: string | null; slug: string | null }> =
        await this.dataSource.query(
          `SELECT u."full_name" AS "name", sp."public_slug" AS "slug"
             FROM "staff_profiles" sp
             LEFT JOIN "users" u ON u."id" = sp."user_id"
            WHERE sp."id" = $1`,
          [visit.staffId],
        );
      doctor = d ?? null;
    }
    return {
      clinic: { name: clinic?.name ?? '', slug: clinic?.slug ?? '' },
      branch: { name: branch?.name ?? null },
      services: services.map((s) => ({
        id: s.id,
        name: s.name,
        price: s.price,
        currency,
      })),
      doctor,
      doctorMode,
    };
  }

  private notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, {
      message: 'Appointment not found',
    });
  }

  private notRebookable(reasons: NotRebookableReason[]): AppError {
    return new AppError(ErrorCode.CONFLICT, {
      message: 'This visit cannot be booked again.',
      publicContext: { reason: 'NOT_REBOOKABLE', reasons },
    });
  }
}
