import { LessThanOrEqual, type EntityManager } from 'typeorm';

import { TenantTaxProfile } from '../../entities/Payments/TenantTaxProfile';
import { TenantTaxProfileVersion } from '../../entities/Payments/TenantTaxProfileVersion';

/**
 * Settings audit T-09: the Tax Profile is the ONE source of a clinic's legal
 * identity (legal name + commercial registration number). The Profile form
 * keeps its own copy for clinics without a Tax Profile, but it may never hold
 * a value that contradicts it — nothing is synchronised or overwritten.
 */
export type LegalIdentitySource = Pick<
  TenantTaxProfileVersion,
  'legal_name_ar' | 'legal_name_en' | 'cr_number'
>;

export type LegalIdentityField = 'legalName' | 'commercialRegistrationNumber';

export const LEGAL_IDENTITY_CONFLICT = 'LEGAL_IDENTITY_CONFLICT';

/** Case-, space- and direction-mark-insensitive form used for comparison only. */
const normalizeName = (value: string): string =>
  value
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const normalizeCr = (value: string): string => value.replace(/\s+/g, '');

const present = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value.trim() !== '';

/**
 * The fields of a Profile save that contradict the Tax Profile. A field the
 * Tax Profile does not fill, or a blank Profile value, never conflicts. A legal
 * name matches when it equals either the Arabic or the English registered name.
 */
export function legalIdentityConflicts(
  submitted: {
    legalName?: string | null;
    commercialRegistrationNumber?: string | null;
  },
  tax: LegalIdentitySource | null,
): LegalIdentityField[] {
  if (!tax) return [];
  const conflicts: LegalIdentityField[] = [];

  const names = [tax.legal_name_ar, tax.legal_name_en]
    .filter(present)
    .map(normalizeName);
  if (
    present(submitted.legalName) &&
    names.length > 0 &&
    !names.includes(normalizeName(submitted.legalName))
  ) {
    conflicts.push('legalName');
  }

  if (
    present(submitted.commercialRegistrationNumber) &&
    present(tax.cr_number) &&
    normalizeCr(submitted.commercialRegistrationNumber) !==
      normalizeCr(tax.cr_number)
  ) {
    conflicts.push('commercialRegistrationNumber');
  }
  return conflicts;
}

/** The clinic's current Tax Profile version, or null when it has never saved one. */
export async function loadCurrentTaxIdentity(
  manager: EntityManager,
  tenantId: string,
): Promise<LegalIdentitySource | null> {
  const profile = await manager
    .getRepository(TenantTaxProfile)
    .findOne({ where: { tenantId } });
  if (!profile?.current_version_id) return null;
  return manager.getRepository(TenantTaxProfileVersion).findOne({
    where: { id: profile.current_version_id, tenantId },
    select: {
      id: true,
      legal_name_ar: true,
      legal_name_en: true,
      cr_number: true,
    },
  });
}

/**
 * The Tax Profile version in force when a document was issued: the newest
 * version saved at or before that instant (versions are append-only, so the
 * answer never changes for an issued document). Null when the clinic had no
 * Tax Profile yet.
 */
export async function loadTaxIdentityAt(
  manager: EntityManager,
  tenantId: string,
  at: Date,
): Promise<LegalIdentitySource | null> {
  return manager.getRepository(TenantTaxProfileVersion).findOne({
    where: { tenantId, created_at: LessThanOrEqual(at) },
    order: { created_at: 'DESC' },
    select: {
      id: true,
      legal_name_ar: true,
      legal_name_en: true,
      cr_number: true,
    },
  });
}

/** The legal name to print in a document locale, falling back to the other language. */
export function legalNameFor(
  tax: LegalIdentitySource | null,
  locale: 'ar' | 'en',
): string | null {
  if (!tax) return null;
  const [first, second] =
    locale === 'en'
      ? [tax.legal_name_en, tax.legal_name_ar]
      : [tax.legal_name_ar, tax.legal_name_en];
  return present(first) ? first : present(second) ? second : null;
}
