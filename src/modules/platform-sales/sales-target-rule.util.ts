import { AppError, ErrorCode } from '../../common/errors';
import type {
  SalesBonusType,
  SalesMetric,
} from '../../entities/Sales/SalesTarget';
import { SALES_AMOUNT_MAX } from './platform-sales.constants';
import { round2 } from '../../common/utils/money.util';

/** The only metric a target can be set for: clinics secured in the month. */
export const SALES_TARGET_METRIC: SalesMetric = 'new_clinics';

/** What the admin typed, before validation. */
export interface SalesTargetRuleInput {
  /** Clinics to secure in the month (whole number, at least 1). */
  targetValue: number;
  /** % of collected revenue paid once the target is reached (> 0). */
  commissionBasePct?: number | null;
  /** Extra % on top of the base once the target is exceeded (>= 0). */
  commissionBonusPct?: number | null;
  /** Revenue currency the commission is calculated on. Default: platform billing currency. */
  commissionCurrency?: string | null;
}

/**
 * A target + its rule exactly as stored. The legacy fields (`currency`,
 * threshold, fixed amount, legacy percent) are carried so a rule read back from
 * an older target can be compared and snapshotted, but a NEW rule always has
 * them `null`.
 */
export interface SalesTargetRule {
  targetValue: number;
  currency: string | null;
  bonusType: SalesBonusType;
  bonusThresholdPct: number | null;
  bonusAmount: number | null;
  bonusPercent: number | null;
  bonusCurrency: string | null;
  commissionBasePct: number | null;
  commissionBonusPct: number | null;
}

const fail = (field: string, message: string): never => {
  throw new AppError(ErrorCode.VALIDATION_ERROR, {
    message,
    publicContext: { field },
  });
};

const present = (v: unknown): boolean => v !== undefined && v !== null;

/** A percentage with at most 2 decimals in `[min, 100]` (`min` exclusive when `exclusive`). */
function checkPct(
  field: string,
  v: unknown,
  { min, exclusive }: { min: number; exclusive: boolean },
): number {
  const n = v as number;
  if (
    typeof n !== 'number' ||
    !Number.isFinite(n) ||
    (exclusive ? n <= min : n < min) ||
    n > 100 ||
    round2(n) !== n
  ) {
    fail(
      field,
      `${field} must be ${exclusive ? 'above' : 'at least'} ${min} and at most 100, with up to 2 decimals`,
    );
  }
  return n;
}

/**
 * Validates a clinic target and its commission rule and fills in the defaults,
 * so the database CHECK constraints (`CHK_sales_targets_bonus_shape`,
 * `CHK_sales_targets_commission_pct`) are never the thing that reports a
 * mistake — they would surface as a 500.
 *
 * Every target written from now on is:
 *   metric `new_clinics`, a whole number of clinics >= 1, rule `commission`
 *   with a base % (> 0) and an overachievement % (>= 0), base + bonus <= 100.
 *
 * Pure: `defaultCurrency` and `allowedCurrencies` are passed in.
 */
export function normalizeSalesTargetRule(
  metric: SalesMetric,
  input: SalesTargetRuleInput,
  defaultCurrency: string,
  allowedCurrencies: readonly string[],
): SalesTargetRule {
  if (metric !== SALES_TARGET_METRIC) {
    fail(
      'metric',
      'Targets are set as a number of clinics (new_clinics); revenue and conversion targets are no longer set',
    );
  }

  const value = input.targetValue;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > SALES_AMOUNT_MAX
  ) {
    fail('targetValue', 'The target must be a whole number of clinics, at least 1');
  }

  if (!present(input.commissionBasePct)) {
    fail('commissionBasePct', 'A base commission percentage is required');
  }
  const base = checkPct('commissionBasePct', input.commissionBasePct, {
    min: 0,
    exclusive: true,
  });
  if (!present(input.commissionBonusPct)) {
    fail('commissionBonusPct', 'An overachievement bonus percentage is required (0 for none)');
  }
  const bonus = checkPct('commissionBonusPct', input.commissionBonusPct, {
    min: 0,
    exclusive: false,
  });
  if (round2(base + bonus) > 100) {
    fail('commissionBonusPct', 'Base and bonus together cannot exceed 100%');
  }

  const raw = input.commissionCurrency ?? defaultCurrency;
  const currency = String(raw).toUpperCase();
  if (!allowedCurrencies.includes(currency)) {
    fail(
      'commissionCurrency',
      `commissionCurrency must be one of ${allowedCurrencies.join(', ')}`,
    );
  }

  return {
    targetValue: value,
    currency: null,
    bonusType: 'commission',
    bonusThresholdPct: null,
    bonusAmount: null,
    bonusPercent: null,
    bonusCurrency: currency,
    commissionBasePct: base,
    commissionBonusPct: bonus,
  };
}

/** Field-by-field equality of two rules — used to skip no-op writes. */
export function sameSalesTargetRule(
  a: SalesTargetRule,
  b: SalesTargetRule,
): boolean {
  return (
    a.targetValue === b.targetValue &&
    a.currency === b.currency &&
    a.bonusType === b.bonusType &&
    a.bonusThresholdPct === b.bonusThresholdPct &&
    a.bonusAmount === b.bonusAmount &&
    a.bonusPercent === b.bonusPercent &&
    a.bonusCurrency === b.bonusCurrency &&
    a.commissionBasePct === b.commissionBasePct &&
    a.commissionBonusPct === b.commissionBonusPct
  );
}
