import {
  FINANCE_METRIC_REGISTRY_KEY,
  METRIC_KEYS,
  METRIC_REGISTRY,
} from './metric-registry';
import { FINANCE_METRIC_KEYS } from './financial-analytics.service';

describe('METRIC_REGISTRY (T022, FR-A002)', () => {
  it('every metric has a non-empty label, definition and source', () => {
    for (const key of METRIC_KEYS) {
      const m = METRIC_REGISTRY[key];
      expect(m.key).toBe(key);
      expect(m.label.length).toBeGreaterThan(0);
      expect(m.definition.length).toBeGreaterThan(0);
      expect(m.source.length).toBeGreaterThan(0);
    }
  });

  // FR-A002 is about SEMANTIC duplication ("the same thing under different
  // names"), not implementation sharing — several genuinely distinct figures
  // (e.g. bookings_platform/bookings_manual/bookings_whatsapp_bot/bookings_public_ai,
  // or rates.cancellation/rates.cancellation_by_patient/rates.cancellation_by_clinic)
  // are legitimately computed together, in one query pass, by the SAME
  // `AnalyticsAggregationService` method — that is an efficiency detail, not a
  // duplicate metric. The real duplicate-detection check is label/definition
  // uniqueness (below): two entries sharing a `source` string MUST still have
  // distinct labels AND distinct definitions, or they really would be the same
  // figure under two names.
  it('entries sharing a source are still definitionally distinct (different label AND definition)', () => {
    const bySource = new Map<string, string[]>();
    for (const key of METRIC_KEYS) {
      const { source } = METRIC_REGISTRY[key];
      bySource.set(source, [...(bySource.get(source) ?? []), key]);
    }
    for (const [source, keys] of bySource) {
      if (keys.length < 2) continue;
      const labels = keys.map((k) => METRIC_REGISTRY[k].label);
      const definitions = keys.map((k) => METRIC_REGISTRY[k].definition);
      expect(new Set(labels).size).toBe(labels.length);
      expect(new Set(definitions).size).toBe(definitions.length);
      void source; // grouping key only — assertion is on the grouped entries
    }
  });

  it('no two entries share the same label under different keys', () => {
    const labels = METRIC_KEYS.map((k) => METRIC_REGISTRY[k].label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('revenue is COLLECTED revenue (spec 018, Q1): captured payments minus refunds dated by completion, never Appointment.total_amount', () => {
    const m = METRIC_REGISTRY['revenue.total'];
    expect(m.source).toContain('collected-revenue.sql');
    expect(m.label).toBe('Collected revenue (net of refunds)');
    expect(m.definition).toMatch(/PAID/);
    expect(m.definition).toMatch(/refund/i);
    expect(m.definition).toMatch(/COMPLETED in the period/);
    expect(m.definition).toMatch(/Never derived from `Appointment.total_amount`/);
  });

  it('no figure is labelled a bare "Revenue" (FR-051): every revenue label names the measure', () => {
    for (const key of METRIC_KEYS) {
      expect(METRIC_REGISTRY[key].label).not.toBe('Revenue');
    }
  });

  describe('finance metrics (spec 018, T031)', () => {
    it('the summary’s metric keys and the registry cover each other exactly', () => {
      expect(Object.keys(FINANCE_METRIC_REGISTRY_KEY).sort()).toEqual(
        [...FINANCE_METRIC_KEYS].sort(),
      );
      for (const metric of FINANCE_METRIC_KEYS) {
        expect(METRIC_KEYS).toContain(FINANCE_METRIC_REGISTRY_KEY[metric]);
      }
    });

    it('collected revenue has ONE definition: the summary reads revenue.total, there is no second entry', () => {
      expect(FINANCE_METRIC_REGISTRY_KEY.collectedRevenue).toBe('revenue.total');
      expect(METRIC_KEYS).not.toContain('finance.collected_revenue' as never);
    });

    it('every finance entry is bilingual: a non-empty Arabic label and definition', () => {
      const financeKeys = METRIC_KEYS.filter((k) => k.startsWith('finance.'));
      expect(financeKeys.length).toBe(11);
      for (const key of [...financeKeys, 'revenue.total' as const]) {
        const ar = METRIC_REGISTRY[key].ar;
        expect(ar?.label.length).toBeGreaterThan(0);
        expect(ar?.definition.length).toBeGreaterThan(20);
        // Arabic script, not a copy of the English text
        expect(ar?.label).toMatch(/[؀-ۿ]/);
        expect(ar?.definition).toMatch(/[؀-ۿ]/);
      }
    });

    it('the wording keeps the rules that matter: refunds by completion, the three refund classes, no double discount', () => {
      expect(METRIC_REGISTRY['finance.refunds'].definition).toMatch(
        /sales refund.*collection reversal.*prepayment refund/s,
      );
      expect(METRIC_REGISTRY['finance.discounts'].definition).toMatch(
        /never added again/,
      );
      expect(METRIC_REGISTRY['finance.net_sales'].definition).toMatch(
        /Not reduced by refunds/,
      );
      expect(METRIC_REGISTRY['finance.operating_profit'].definition).toMatch(
        /Collection reversals and prepayment refunds are excluded/,
      );
    });
  });
});
