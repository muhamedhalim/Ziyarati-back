import {
  RESOURCE_LIMIT_MAP,
  USAGE_METRIC,
  USAGE_METRIC_MAP,
} from '../subscription-billing/usage-metric';
import {
  METERED_METRIC_KEYS,
  PLAN_LIMIT_COLUMN,
} from './usage-metrics.registry';

/** Audit S-09: the plan-limit column map is derived, never a second copy. */
describe('PLAN_LIMIT_COLUMN', () => {
  it('keeps the columns it has always had', () => {
    expect(PLAN_LIMIT_COLUMN).toMatchObject({
      aiTokens: 'max_ai_tokens',
      whatsappMessages: 'max_whatsapp_messages',
      appointments: 'max_appointments',
      campaigns: 'max_campaigns',
      invoices: 'max_invoices',
    });
  });

  it('covers every metered metric, with the Subscription Module column', () => {
    expect(Object.values(METERED_METRIC_KEYS).sort()).toEqual(
      Object.values(USAGE_METRIC).sort(),
    );
    for (const [key, metric] of Object.entries(METERED_METRIC_KEYS)) {
      expect(PLAN_LIMIT_COLUMN[key]).toBe(USAGE_METRIC_MAP[metric].limitColumn);
    }
  });

  it('includes every count-based limit unchanged', () => {
    expect(PLAN_LIMIT_COLUMN).toMatchObject(RESOURCE_LIMIT_MAP);
  });
});
