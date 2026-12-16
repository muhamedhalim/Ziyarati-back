import type { ResourceMetric } from '../entitlements/usage-metric';

/**
 * The resources a clinic can accumulate by itself and must therefore fit inside a
 * plan before that plan may apply to it. Monthly meters (AI tokens, appointments,
 * campaigns, WhatsApp messages) are not here: consumed units cannot be given back.
 *
 * This is the ONE list. Each entry's `caps` are the `RESOURCE_LIMIT_MAP` metrics
 * that cap it, i.e. the same metrics the create/upload seams enforce. Storage has
 * two byte caps over one total, so the lower one binds (as `UsageService.storageCap`
 * does on upload).
 */
export type PlanFitResourceKey =
  | 'branches'
  | 'employees'
  | 'whatsappNumbers'
  | 'customers'
  | 'storageBytes'
  | 'knowledgeBaseFiles'
  | 'trainingFiles';

export interface PlanFitResourceSpec {
  resource: PlanFitResourceKey;
  unit: 'count' | 'bytes';
  caps: readonly ResourceMetric[];
  /** Frontend pages where the clinic can remove this resource. */
  managePaths: readonly string[];
}

export const PLAN_FIT_RESOURCES: readonly PlanFitResourceSpec[] = [
  {
    resource: 'branches',
    unit: 'count',
    caps: ['branches'],
    managePaths: ['/app/branches'],
  },
  {
    resource: 'employees',
    unit: 'count',
    caps: ['employees'],
    managePaths: ['/app/staff'],
  },
  {
    resource: 'whatsappNumbers',
    unit: 'count',
    caps: ['whatsappNumbers'],
    managePaths: ['/app/settings?tab=integrations'],
  },
  {
    resource: 'customers',
    unit: 'count',
    caps: ['customers'],
    managePaths: ['/app/crm'],
  },
  {
    resource: 'storageBytes',
    unit: 'bytes',
    caps: ['storageBytes', 'uploadedFiles'],
    // There is no central storage page: files live with patients and AI content.
    managePaths: ['/app/crm', '/app/ai?tab=knowledge'],
  },
  {
    resource: 'knowledgeBaseFiles',
    unit: 'count',
    caps: ['knowledgeBaseFiles'],
    managePaths: ['/app/ai?tab=knowledge'],
  },
  {
    resource: 'trainingFiles',
    unit: 'bytes',
    caps: ['trainingFiles'],
    managePaths: ['/app/ai?tab=knowledge'],
  },
];

/** The pages on which the clinic can reduce any of `resources`. */
export function managePathsFor(
  resources: readonly PlanFitResourceKey[],
): string[] {
  const paths = PLAN_FIT_RESOURCES.filter((spec) =>
    resources.includes(spec.resource),
  ).flatMap((spec) => spec.managePaths);
  return [...new Set(paths)];
}
