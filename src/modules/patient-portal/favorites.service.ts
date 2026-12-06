import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { FavoriteTargetType } from '../../entities/Patients/PatientFavorite';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { eligibleClinic } from '../public-discovery/public-discovery.service';
import { providerIdentityColumns } from '../public-discovery/provider-projection';
import { eligibleProviderSql } from '../staff/provider-eligibility.sql';
import { publicClinicLogoUrl } from '../tenant/tenant-logo.util';

/** Enough for any real use; stops one account from filling the table. */
export const MAX_FAVORITES = 200;

export interface FavoriteClinic {
  slug: string;
  name: string;
  logoUrl: string | null;
  city: { nameAr: string | null; nameEn: string | null } | null;
}

export interface FavoriteDoctor {
  slug: string;
  name: string | null;
  title: string | null;
  clinicName: string;
  clinicSlug: string;
}

export interface FavoritesView {
  clinics: FavoriteClinic[];
  doctors: FavoriteDoctor[];
}

/** A doctor the public pages offer: the same rule as `PublicDiscoveryService.doctorDetail`. */
const DOCTOR_OFFERED = `sp."deleted_at" IS NULL
          AND sp."is_available_for_booking" = true
          AND ${eligibleProviderSql('sp')}`;

const CLINICS_SQL = `
  SELECT t."id", t."slug", t."name", t."logo_url",
         (SELECT c."name_ar" FROM "branches" b JOIN "cities" c ON c."id" = b."city_id"
           WHERE b."tenantId" = t."id" AND b."is_active" = true AND b."deleted_at" IS NULL
           ORDER BY b."created_at" ASC LIMIT 1) AS "city_ar",
         (SELECT c."name_en" FROM "branches" b JOIN "cities" c ON c."id" = b."city_id"
           WHERE b."tenantId" = t."id" AND b."is_active" = true AND b."deleted_at" IS NULL
           ORDER BY b."created_at" ASC LIMIT 1) AS "city_en"
    FROM "patient_favorites" f
    JOIN "tenants" t ON t."id" = f."tenantId"
    LEFT JOIN "tenant_settings" ts ON ts."tenant_id" = t."id"
   WHERE f."patient_id" = $1 AND f."target_type" = 'CLINIC' AND ${eligibleClinic()}
   ORDER BY f."created_at" DESC`;

const DOCTORS_SQL = `
  SELECT sp."public_slug", u."full_name", ${providerIdentityColumns('sp')},
         t."name" AS "clinic_name", t."slug" AS "clinic_slug"
    FROM "patient_favorites" f
    JOIN "staff_profiles" sp ON sp."id" = f."staff_profile_id" AND sp."tenantId" = f."tenantId"
    LEFT JOIN "users" u ON u."id" = sp."user_id"
    JOIN "tenants" t ON t."id" = f."tenantId"
    LEFT JOIN "tenant_settings" ts ON ts."tenant_id" = t."id"
   WHERE f."patient_id" = $1 AND f."target_type" = 'DOCTOR'
     AND ${DOCTOR_OFFERED} AND ${eligibleClinic()}
   ORDER BY f."created_at" DESC`;

/** An offered clinic by its public slug. */
const OFFERED_CLINIC_SQL = `
  SELECT t."id" AS "tenant_id", NULL::uuid AS "staff_id"
    FROM "tenants" t
    LEFT JOIN "tenant_settings" ts ON ts."tenant_id" = t."id"
   WHERE t."slug" = $1 AND ${eligibleClinic()}`;

/** An offered doctor by its public slug. */
const OFFERED_DOCTOR_SQL = `
  SELECT t."id" AS "tenant_id", sp."id" AS "staff_id"
    FROM "staff_profiles" sp
    JOIN "tenants" t ON t."id" = sp."tenantId"
    LEFT JOIN "tenant_settings" ts ON ts."tenant_id" = t."id"
   WHERE sp."public_slug" = $1 AND ${DOCTOR_OFFERED} AND ${eligibleClinic()}`;

/**
 * Spec 022, task T053 — the patient's favourite clinics and doctors (contracts/patient-portal-api.md
 * §Favorites, FR-P004).
 *
 * Addressed by public slug, like the marketplace pages. Only what the public pages currently offer
 * can be added, and only that is listed: a clinic that stops being offered (listing suspended,
 * public booking switched off, platform access lost) or a doctor no longer bookable drops out of
 * the list without the row being touched, and comes back if it is offered again. Removal works on
 * any stored favourite. Adding is idempotent.
 *
 * The whole surface is a 404 while `PATIENT_PORTAL_ENABLED` is off.
 */
@Injectable()
export class FavoritesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  async list(me: PatientPrincipal): Promise<FavoritesView> {
    this.assertEnabled();
    const [clinics, doctors] = await Promise.all([
      this.dataSource.query(CLINICS_SQL, [me.id]) as Promise<
        Array<Record<string, string | null>>
      >,
      this.dataSource.query(DOCTORS_SQL, [me.id]) as Promise<
        Array<Record<string, string | null>>
      >,
    ]);
    return {
      clinics: clinics.map((r) => ({
        slug: r.slug as string,
        name: r.name as string,
        logoUrl: publicClinicLogoUrl(r.id as string, r.logo_url as string),
        city:
          r.city_ar || r.city_en
            ? { nameAr: r.city_ar ?? null, nameEn: r.city_en ?? null }
            : null,
      })),
      doctors: doctors.map((r) => ({
        slug: r.public_slug as string,
        name: r.full_name ?? null,
        title: r.title ?? null,
        clinicName: r.clinic_name as string,
        clinicSlug: r.clinic_slug as string,
      })),
    };
  }

  async add(
    me: PatientPrincipal,
    target: { type: FavoriteTargetType; slug: string },
  ): Promise<FavoritesView> {
    this.assertEnabled();
    const found = await this.resolveOffered(target);
    await this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `patient-favorites:${me.id}`,
      ]);
      const [{ count }] = (await em.query(
        `SELECT COUNT(*)::int AS "count" FROM "patient_favorites" WHERE "patient_id" = $1`,
        [me.id],
      )) as Array<{ count: number }>;
      if (count >= MAX_FAVORITES) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `You can save up to ${MAX_FAVORITES} favourites.`,
          publicContext: { reason: 'FAVORITE_LIMIT', max: MAX_FAVORITES },
        });
      }
      await em.query(
        `INSERT INTO "patient_favorites" ("patient_id", "target_type", "tenantId", "staff_profile_id")
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [me.id, target.type, found.tenant_id, found.staff_id],
      );
    });
    return this.list(me);
  }

  async remove(
    me: PatientPrincipal,
    target: { type: FavoriteTargetType; slug: string },
  ): Promise<void> {
    this.assertEnabled();
    // Any stored favourite, offered or not: a patient can always take one off their list.
    if (target.type === 'CLINIC') {
      await this.dataSource.query(
        `DELETE FROM "patient_favorites" f USING "tenants" t
          WHERE f."patient_id" = $1 AND f."target_type" = 'CLINIC'
            AND t."id" = f."tenantId" AND t."slug" = $2`,
        [me.id, target.slug],
      );
      return;
    }
    await this.dataSource.query(
      `DELETE FROM "patient_favorites" f USING "staff_profiles" sp
        WHERE f."patient_id" = $1 AND f."target_type" = 'DOCTOR'
          AND sp."id" = f."staff_profile_id" AND sp."public_slug" = $2`,
      [me.id, target.slug],
    );
  }

  private async resolveOffered(target: {
    type: FavoriteTargetType;
    slug: string;
  }): Promise<{ tenant_id: string; staff_id: string | null }> {
    const rows = (await this.dataSource.query(
      target.type === 'CLINIC' ? OFFERED_CLINIC_SQL : OFFERED_DOCTOR_SQL,
      [target.slug],
    )) as Array<{ tenant_id: string; staff_id: string | null }>;
    if (!rows[0]) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message:
          target.type === 'CLINIC' ? 'Clinic not found' : 'Doctor not found',
      });
    }
    return rows[0];
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true') {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Not found' });
    }
  }
}
