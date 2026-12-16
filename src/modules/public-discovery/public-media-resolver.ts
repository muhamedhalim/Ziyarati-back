import { DataSource } from 'typeorm';

import { isStoredLogoKey } from '../tenant/tenant-logo.util';
import { isStoredCoverKey } from '../marketplace-listing/listing-cover.util';
import { eligibleProviderSql } from '../staff/provider-eligibility.sql';
import { isUuid, eligibleClinic } from './public-discovery.shared';

/**
 * Resolves the storage source of public images (doctor avatars, clinic logos
 * and covers) for the public media routes (audit P-02).
 *
 * Part of `PublicDiscoveryService`, moved out verbatim: the service builds one
 * instance and delegates, so its constructor and public API are unchanged.
 */
export class PublicMediaResolver {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Marketplace BE-3 (T099, contract C12) — resolves an eligible doctor's
   * `avatar_storage_key` for the streaming proxy. Re-checks eligibility
   * PER REQUEST (never cached): clinic APPROVED/active/undeleted/opted-in,
   * staff available-for-booking/undeleted. Returns `null` for an unknown
   * slug, an ineligible doctor, or a doctor with no stored avatar — the
   * controller maps every one of those to the SAME 404, so they are
   * indistinguishable from the outside (SC-019).
   */
  async resolveDoctorAvatarSource(
    slug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const rows = await this.dataSource.query(
      `SELECT sp."tenantId" AS tenant_id, sp.avatar_storage_key
         FROM staff_profiles sp
         JOIN tenants t ON t.id = sp."tenantId"
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE sp.public_slug = $1
          AND sp.deleted_at IS NULL
          AND sp.is_available_for_booking = true
          AND ${eligibleProviderSql('sp')}
          AND ${eligibleClinic()}`,
      [slug.trim()],
    );
    const row = rows[0] as
      | { tenant_id: string; avatar_storage_key: string | null }
      | undefined;
    if (!row || !row.avatar_storage_key) return null;
    return { tenantId: row.tenant_id, storageKey: row.avatar_storage_key };
  }

  /**
   * Stored logo key of a clinic that is publicly listed RIGHT NOW, addressed by id or slug.
   * Eligibility is re-checked on every request; unknown / ineligible / no-logo / legacy
   * external-URL clinics are all the same null (-> one indistinguishable 404).
   */
  async resolveClinicLogoSource(
    idOrSlug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const trimmed = idOrSlug.trim();
    const rows = await this.dataSource.query(
      `SELECT t.id, t.logo_url
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE ${isUuid(trimmed) ? 't.id = $1::uuid' : 't.slug = $1'}
          AND ${eligibleClinic()}`,
      [trimmed],
    );
    const row = rows[0] as { id: string; logo_url: string | null } | undefined;
    if (!row || !isStoredLogoKey(row.logo_url)) return null;
    return { tenantId: row.id, storageKey: row.logo_url as string };
  }

  /**
   * Stream source of a clinic's marketplace cover (spec 022, T036): an eligible clinic whose listing is
   * APPROVED and holds a cover of its own. Anything else is null — the caller answers one uniform 404.
   */
  async resolveClinicCoverSource(
    idOrSlug: string,
  ): Promise<{ tenantId: string; storageKey: string } | null> {
    const trimmed = idOrSlug.trim();
    const rows = await this.dataSource.query(
      `SELECT t.id, mpl.cover_storage_key
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         JOIN clinic_marketplace_listings mpl ON mpl.tenant_id = t.id AND mpl.status = 'APPROVED'
        WHERE ${isUuid(trimmed) ? 't.id = $1::uuid' : 't.slug = $1'}
          AND ${eligibleClinic()}`,
      [trimmed],
    );
    const row = rows[0] as
      | { id: string; cover_storage_key: string | null }
      | undefined;
    if (!row || !isStoredCoverKey(row.cover_storage_key, row.id)) return null;
    return { tenantId: row.id, storageKey: row.cover_storage_key };
  }
}
