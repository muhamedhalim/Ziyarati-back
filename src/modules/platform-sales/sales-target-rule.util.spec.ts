import { AppError } from '../../common/errors';
import {
  normalizeSalesTargetRule,
  sameSalesTargetRule,
  type SalesTargetRuleInput,
} from './sales-target-rule.util';

const CURRENCIES = ['SAR', 'USD'];
const norm = (input: Partial<SalesTargetRuleInput>, metric: 'new_clinics' | 'subscription_revenue' | 'paid_conversions' = 'new_clinics') =>
  normalizeSalesTargetRule(
    metric,
    { targetValue: 10, commissionBasePct: 5, commissionBonusPct: 2, ...input } as SalesTargetRuleInput,
    'SAR',
    CURRENCIES,
  );

/** The field an AppError reports, or a marker that nothing was thrown. */
const fieldOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return '<none>';
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return ((e as AppError).publicContext as { field?: string } | undefined)?.field;
  }
};

describe('normalizeSalesTargetRule (clinic target + commission)', () => {
  it('stores a clinic target with its base and overachievement percentages', () => {
    expect(norm({})).toEqual({
      targetValue: 10,
      currency: null,
      bonusType: 'commission',
      bonusThresholdPct: null,
      bonusAmount: null,
      bonusPercent: null,
      bonusCurrency: 'SAR',
      commissionBasePct: 5,
      commissionBonusPct: 2,
    });
  });

  it('never stores a minimum threshold, fixed amount or legacy percent', () => {
    const r = norm({ targetValue: 3, commissionBasePct: 7.5, commissionBonusPct: 0 });
    expect(r.bonusThresholdPct).toBeNull();
    expect(r.bonusAmount).toBeNull();
    expect(r.bonusPercent).toBeNull();
  });

  it('only accepts the clinic metric', () => {
    expect(fieldOf(() => norm({}, 'subscription_revenue'))).toBe('metric');
    expect(fieldOf(() => norm({}, 'paid_conversions'))).toBe('metric');
  });

  it('needs a whole number of clinics, at least 1', () => {
    expect(fieldOf(() => norm({ targetValue: 0 }))).toBe('targetValue');
    expect(fieldOf(() => norm({ targetValue: -1 }))).toBe('targetValue');
    expect(fieldOf(() => norm({ targetValue: 2.5 }))).toBe('targetValue');
    expect(fieldOf(() => norm({ targetValue: Number.NaN }))).toBe('targetValue');
    expect(norm({ targetValue: 1 }).targetValue).toBe(1);
  });

  it('requires both percentages (the bonus may be 0)', () => {
    expect(fieldOf(() => norm({ commissionBasePct: undefined }))).toBe('commissionBasePct');
    expect(fieldOf(() => norm({ commissionBonusPct: undefined }))).toBe('commissionBonusPct');
    expect(fieldOf(() => norm({ commissionBonusPct: null }))).toBe('commissionBonusPct');
    expect(norm({ commissionBonusPct: 0 }).commissionBonusPct).toBe(0);
  });

  it('bounds the percentages: base > 0, bonus >= 0, each <= 100, 2 decimals, sum <= 100', () => {
    expect(fieldOf(() => norm({ commissionBasePct: 0 }))).toBe('commissionBasePct');
    expect(fieldOf(() => norm({ commissionBasePct: -1 }))).toBe('commissionBasePct');
    expect(fieldOf(() => norm({ commissionBasePct: 101, commissionBonusPct: 0 }))).toBe('commissionBasePct');
    expect(fieldOf(() => norm({ commissionBasePct: 1.234 }))).toBe('commissionBasePct');
    expect(fieldOf(() => norm({ commissionBonusPct: -0.5 }))).toBe('commissionBonusPct');
    expect(fieldOf(() => norm({ commissionBasePct: 60, commissionBonusPct: 40.01 }))).toBe('commissionBonusPct');
    expect(norm({ commissionBasePct: 60, commissionBonusPct: 40 }).commissionBonusPct).toBe(40);
    expect(norm({ commissionBasePct: 0.01, commissionBonusPct: 0 }).commissionBasePct).toBe(0.01);
  });

  it('defaults the commission currency and only allows billing currencies', () => {
    expect(norm({ commissionCurrency: 'usd' }).bonusCurrency).toBe('USD');
    expect(norm({ commissionCurrency: null }).bonusCurrency).toBe('SAR');
    expect(fieldOf(() => norm({ commissionCurrency: 'EUR' }))).toBe('commissionCurrency');
  });
});

describe('sameSalesTargetRule', () => {
  it('treats a change to either percentage as a change', () => {
    const a = norm({});
    expect(sameSalesTargetRule(a, norm({}))).toBe(true);
    expect(sameSalesTargetRule(a, norm({ commissionBasePct: 6 }))).toBe(false);
    expect(sameSalesTargetRule(a, norm({ commissionBonusPct: 3 }))).toBe(false);
    expect(sameSalesTargetRule(a, norm({ targetValue: 11 }))).toBe(false);
  });

  it('a legacy rule is never "the same" as its commission replacement', () => {
    const legacy = {
      ...norm({}),
      bonusType: 'fixed_on_threshold' as const,
      bonusThresholdPct: 100,
      bonusAmount: 500,
      commissionBasePct: null,
      commissionBonusPct: null,
    };
    expect(sameSalesTargetRule(legacy, norm({}))).toBe(false);
  });
});
