import { EntityManager, In, Repository } from 'typeorm';

import { ServiceCategory } from '../../entities/Services/ServiceCategory';
import { ProfessionalTitle } from '../../entities/Staff/professional-title.enum';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffServiceCategory } from '../../entities/Staff/StaffServiceCategory';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';
import { ROLE } from '../../rbac/rbac.constants';

/**
 * Rules of the medical provider profile. The account role only decides who MAY
 * hold one (a doctor must, an owner may opt in, nobody else can); the grade and
 * the classifications are always stated explicitly, never inferred from it.
 */

/** A classification as shown on a provider. */
export interface StaffClassification {
  id: string;
  name: string;
  parent_id: string | null;
  parent_name: string | null;
}

export interface MedicalProfileInput {
  isMedicalProvider?: boolean;
  professionalTitle?: ProfessionalTitle;
  classificationIds?: string[];
}

export interface MedicalProfileCurrent {
  isMedicalProvider: boolean;
  professionalTitle: ProfessionalTitle | null;
  classificationCount: number;
}

export type MedicalProfileChange =
  | { kind: 'keep' }
  | { kind: 'clear' }
  | {
      kind: 'set';
      isMedicalProvider: boolean;
      professionalTitle: ProfessionalTitle | null;
      /** Omitted = the existing links stay. */
      classificationIds?: string[];
    };

export const NO_MEDICAL_PROFILE: MedicalProfileCurrent = {
  isMedicalProvider: false,
  professionalTitle: null,
  classificationCount: 0,
};

export const touchesMedicalProfile = (input: MedicalProfileInput): boolean =>
  input.isMedicalProvider !== undefined ||
  input.professionalTitle !== undefined ||
  input.classificationIds !== undefined;

export function medicalProfileRequired(): AppError {
  return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
    message:
      'A medical provider needs a professional title and at least one classification',
    publicContext: { reason: 'MEDICAL_PROFILE_REQUIRED' },
  });
}

export function medicalProfileNotAllowed(): AppError {
  return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
    message:
      'Only a doctor or the clinic owner can have a medical provider profile',
    publicContext: { reason: 'MEDICAL_PROFILE_NOT_ALLOWED' },
  });
}

/**
 * What a create/update request means for the profile. Pure: validated before
 * anything is written. `roleSlugs` are the roles the account WILL hold.
 */
export function resolveMedicalProfileChange(args: {
  roleSlugs: readonly string[];
  becomingDoctor: boolean;
  leavingDoctor: boolean;
  current: MedicalProfileCurrent;
  input: MedicalProfileInput;
}): MedicalProfileChange {
  const { roleSlugs, current, input } = args;
  const isDoctor = roleSlugs.includes(ROLE.DOCTOR);
  const isOwner = roleSlugs.includes(ROLE.OWNER);

  if (!isDoctor && !isOwner) {
    if (
      input.isMedicalProvider === true ||
      input.professionalTitle !== undefined ||
      (input.classificationIds?.length ?? 0) > 0
    ) {
      throw medicalProfileNotAllowed();
    }
    return args.leavingDoctor ? { kind: 'clear' } : { kind: 'keep' };
  }

  if (isDoctor && input.isMedicalProvider === false) {
    throw medicalProfileRequired();
  }
  if (!args.becomingDoctor && !touchesMedicalProfile(input)) {
    return { kind: 'keep' };
  }

  const enabled =
    isDoctor || (input.isMedicalProvider ?? current.isMedicalProvider);
  const professionalTitle =
    input.professionalTitle ?? current.professionalTitle;
  const count = input.classificationIds?.length ?? current.classificationCount;
  if (enabled && (!professionalTitle || count < 1)) {
    throw medicalProfileRequired();
  }
  return {
    kind: 'set',
    isMedicalProvider: enabled,
    professionalTitle,
    classificationIds: input.classificationIds,
  };
}

/** Selected in Services → Classifications, together with its main category. */
export function isSelectedCategory(
  category: ServiceCategory | null | undefined,
): category is ServiceCategory {
  if (!category || !category.is_active) return false;
  return !category.parent_id || category.parent?.is_active === true;
}

/** Every id must be a live, selected category of THIS clinic. */
export async function assertSelectableCategories(
  manager: EntityManager,
  tenantId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  const found = await manager.getRepository(ServiceCategory).find({
    where: { id: In([...ids]), tenant: { id: tenantId } },
    relations: { parent: true },
  });
  const selectable = new Set(
    found.filter((c) => isSelectedCategory(c)).map((c) => c.id),
  );
  const refused = ids.filter((id) => !selectable.has(id));
  if (refused.length) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'One or more classifications are not selected for this clinic',
      publicContext: {
        reason: 'CATEGORY_NOT_SELECTED',
        classificationIds: refused,
      },
    });
  }
}

/**
 * Replace-all over the SELECTED links, inside the caller's transaction. A link
 * to a category the clinic has since deselected is hidden from reads and kept,
 * so it returns when the category is selected again (same rule as services).
 */
export async function replaceClassifications(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
  ids: readonly string[],
): Promise<void> {
  await assertSelectableCategories(manager, tenantId, ids);
  const repo = manager.getRepository(StaffServiceCategory);
  const existing = await repo.find({
    where: { staff: { id: staffId }, tenant: { id: tenantId } },
    relations: { category: { parent: true } },
  });
  const removable = existing.filter(
    (link) => !link.category || isSelectedCategory(link.category),
  );
  if (removable.length) await repo.remove(removable);
  if (!ids.length) return;
  await repo.save(
    ids.map((categoryId) =>
      repo.create({
        staff: { id: staffId } as StaffProfile,
        category: { id: categoryId } as ServiceCategory,
        tenant: { id: tenantId } as Tenant,
      }),
    ),
  );
}

/** Selected classifications per staff id, one query, sorted by name. */
export async function loadClassifications(
  repo: Repository<StaffServiceCategory>,
  tenantId: string,
  staffIds: readonly string[],
): Promise<Map<string, StaffClassification[]>> {
  const out = new Map<string, StaffClassification[]>();
  if (!staffIds.length) return out;
  const links = await repo.find({
    where: { staff: { id: In([...staffIds]) }, tenant: { id: tenantId } },
    relations: { staff: true, category: { parent: true } },
  });
  for (const link of links) {
    const c = link.category;
    if (!isSelectedCategory(c)) continue;
    const list = out.get(link.staff.id) ?? [];
    list.push({
      id: c.id,
      name: c.name,
      parent_id: c.parent_id ?? null,
      parent_name: c.parent?.name ?? null,
    });
    out.set(link.staff.id, list);
  }
  for (const list of out.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }
  return out;
}
