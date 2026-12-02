/**
 * Professional grade of a MEDICAL PROVIDER. Deliberately independent of the
 * account role: a clinic owner can be a consultant, and holding the `doctor`
 * role never implies a particular title.
 */
export enum ProfessionalTitle {
  PHYSICIAN = 'PHYSICIAN',
  SPECIALIST = 'SPECIALIST',
  CONSULTANT = 'CONSULTANT',
}

export const STAFF_PROFESSIONAL_TITLE_ENUM_NAME =
  'staff_professional_title_enum';

export const PROFESSIONAL_TITLE_LABELS: Record<
  ProfessionalTitle,
  { en: string; ar: string }
> = {
  [ProfessionalTitle.PHYSICIAN]: { en: 'Physician', ar: 'طبيب' },
  [ProfessionalTitle.SPECIALIST]: { en: 'Specialist', ar: 'أخصائي' },
  [ProfessionalTitle.CONSULTANT]: { en: 'Consultant', ar: 'استشاري' },
};

/** English label of a stored grade, or null for someone with none. */
export function professionalTitleLabel(
  title: ProfessionalTitle | null | undefined,
): string | null {
  return title ? PROFESSIONAL_TITLE_LABELS[title].en : null;
}

/**
 * SQL counterpart of {@link professionalTitleLabel} over `staff_profiles`
 * aliased `alias`: NULL unless the row is an enabled medical provider.
 */
export function professionalTitleLabelSql(alias = 'sp'): string {
  const cases = Object.entries(PROFESSIONAL_TITLE_LABELS)
    .map(([code, label]) => `WHEN '${code}' THEN '${label.en}'`)
    .join(' ');
  return `(CASE WHEN ${alias}.is_medical_provider THEN CASE ${alias}.professional_title::text ${cases} END END)`;
}

/** Reads a grade from its code or its English/Arabic label (imports). */
export function parseProfessionalTitle(
  raw: string | null | undefined,
): ProfessionalTitle | undefined {
  const value = (raw ?? '').trim().toLowerCase().replace(/[أإ]/g, 'ا');
  if (!value) return undefined;
  const match = Object.entries(PROFESSIONAL_TITLE_LABELS).find(
    ([code, label]) =>
      [code, label.en, label.ar].some(
        (v) => v.toLowerCase().replace(/[أإ]/g, 'ا') === value,
      ),
  );
  return match?.[0] as ProfessionalTitle | undefined;
}
