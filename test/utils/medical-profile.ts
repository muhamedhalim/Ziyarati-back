import type { DataSource } from 'typeorm';

import { ProfessionalTitle } from '../../src/entities/Staff/professional-title.enum';

const NAME = 'E2E Classification';

/**
 * Spread into a doctor's `StaffProfile` when a suite writes it directly: the
 * `doctor` role alone no longer makes anyone a bookable provider.
 */
export const PHYSICIAN_PROFILE = {
  is_medical_provider: true,
  professional_title: ProfessionalTitle.PHYSICIAN,
} as const;

/** Links a provider to a classification, so they cover its services. */
export async function linkClassification(
  ds: DataSource,
  tenantId: string,
  staffId: string,
  categoryId: string,
): Promise<void> {
  await ds.query(
    `INSERT INTO staff_service_categories ("staffId", "categoryId", "tenantId")
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [staffId, categoryId, tenantId],
  );
}

/**
 * Assigns services to a provider — the `staff_services` link the clinic configures
 * (`PUT /staff/:id/services`). The public booking surfaces offer and book only what is configured: the
 * ticked services, or with none ticked the services in the provider's classifications. A fixture that
 * books an uncategorised service must therefore assign it.
 */
export async function assignServices(
  ds: DataSource,
  tenantId: string,
  staffId: string,
  serviceIds: string[],
): Promise<void> {
  for (const serviceId of serviceIds) {
    await ds.query(
      `INSERT INTO staff_services ("tenantId", "staffId", "serviceId") VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [tenantId, staffId, serviceId],
    );
  }
}

/** A selected main classification of the clinic, created on first use. */
export async function ensureClassification(
  ds: DataSource,
  tenantId: string,
  name = NAME,
): Promise<string> {
  const [existing] = (await ds.query(
    `SELECT id FROM service_categories
      WHERE "tenantId" = $1 AND name = $2 AND "parentId" IS NULL AND deleted_at IS NULL`,
    [tenantId, name],
  )) as Array<{ id: string }>;
  if (existing) {
    await ds.query(
      `UPDATE service_categories SET is_active = true WHERE id = $1`,
      [existing.id],
    );
    return existing.id;
  }
  const [created] = (await ds.query(
    `INSERT INTO service_categories (name, "tenantId", is_active) VALUES ($1, $2, true) RETURNING id`,
    [name, tenantId],
  )) as Array<{ id: string }>;
  return created.id;
}

/** The medical fields `POST /staff/from-new-user` requires for a doctor. */
export async function doctorProfile(
  ds: DataSource,
  tenantId: string,
): Promise<{
  professionalTitle: ProfessionalTitle;
  classificationIds: string[];
}> {
  return {
    professionalTitle: ProfessionalTitle.PHYSICIAN,
    classificationIds: [await ensureClassification(ds, tenantId)],
  };
}
