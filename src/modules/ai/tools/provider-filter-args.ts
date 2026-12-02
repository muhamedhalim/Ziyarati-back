import { ProfessionalTitle } from '../../../entities/Staff/professional-title.enum';
import type { ProviderRosterFilter } from '../../public-discovery/provider-projection';
import type { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';

/** The grade / classification filters shared by both provider-listing tools. */

const CLASSIFICATION_MAX = 80;

export const PROVIDER_FILTER_PARAMETERS = {
  professionalTitle: {
    type: 'string',
    enum: Object.values(ProfessionalTitle),
    description:
      'Only doctors of this grade: PHYSICIAN (طبيب), SPECIALIST (أخصائي) or CONSULTANT (استشاري).',
  },
  classification: {
    type: 'string',
    description:
      'Only doctors in this classification, by name or part of it, e.g. "جلدية" or "Dermatology". Never derive it from a symptom.',
  },
} as const;

export function providerFilterFromArgs(
  args: Record<string, unknown>,
): ProviderRosterFilter {
  const grade = Object.values(ProfessionalTitle).find(
    (v) => v === args.professionalTitle,
  );
  const classification =
    typeof args.classification === 'string'
      ? args.classification.trim().slice(0, CLASSIFICATION_MAX)
      : '';
  return {
    ...(grade ? { professionalTitle: grade } : {}),
    ...(classification ? { classification } : {}),
  };
}

/**
 * A classification text that matched nobody may simply be spelled or worded
 * differently: hand the model the clinic's real names so it can retry rather
 * than tell the patient there is no such doctor.
 */
export async function classificationHint(
  discovery: PublicDiscoveryService,
  tenantId: string,
  filter: ProviderRosterFilter,
  matched: number,
): Promise<{ availableClassifications?: string[] }> {
  if (!filter.classification || matched > 0) return {};
  return {
    availableClassifications:
      await discovery.listProviderClassificationNames(tenantId),
  };
}
