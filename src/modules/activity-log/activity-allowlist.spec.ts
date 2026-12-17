import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  ACTIVITY_VISIBLE_AUDIT_ACTIONS,
  isActivityVisible,
} from './activity-allowlist';
import {
  ALL_FINANCE_ACTIVITY_ACTIONS,
  FINANCE_ACTIVITY_ACTION_SLICES,
  RELEASED_FINANCE_ACTIVITY_ACTIONS,
  RELEASED_FINANCE_SLICE,
  SELF_APPROVED_KEY,
} from './finance-activity-actions';

describe('activity-allowlist (T023, FR-U007)', () => {
  it('an unlisted action is invisible — the default is exclusion', () => {
    expect(isActivityVisible('some.brand_new.action_nobody_reviewed')).toBe(
      false,
    );
    expect(isActivityVisible('')).toBe(false);
  });

  it('every listed action is visible', () => {
    for (const action of ACTIVITY_VISIBLE_AUDIT_ACTIONS) {
      expect(isActivityVisible(action)).toBe(true);
    }
  });

  it('the list has no duplicates', () => {
    expect(new Set(ACTIVITY_VISIBLE_AUDIT_ACTIONS).size).toBe(
      ACTIVITY_VISIBLE_AUDIT_ACTIONS.length,
    );
  });

  /**
   * The inverse failure mode to FR-U007's intended one.
   *
   * An action listed here with NO writer anywhere is not a safe default — it
   * is the Activity log promising the clinic a kind of activity it can never
   * actually show. Four such entries (`clinical.entry.created`,
   * `clinical.entry.corrected`, `queue.patient_checked_in`,
   * `waitlist.offer_accepted`) sat here for a full release exactly that way.
   *
   * Scanning the source is deliberate over a hand-maintained second list: a
   * second list would need the same discipline this test exists to enforce.
   */
  describe('every listed action has a writer somewhere in src/', () => {
    const SRC = join(__dirname, '..', '..');

    const sources = (function collect(
      dir: string,
      out: string[] = [],
    ): string[] {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          collect(full, out);
        } else if (
          name.endsWith('.ts') &&
          !name.endsWith('.spec.ts') &&
          // The allow-list itself names every action by definition, and the
          // migrations directory is schema, not a writer.
          full !== join(__dirname, 'activity-allowlist.ts') &&
          // Spec 018: the finance registry names every finance action by
          // definition (released or not), so it is not a writer either.
          full !== join(__dirname, 'finance-activity-actions.ts') &&
          !full.includes(join('src', 'migrations'))
        ) {
          out.push(full);
        }
      }
      return out;
    })(SRC);

    const haystack = sources.map((f) => readFileSync(f, 'utf8')).join('\n');

    it.each(ACTIVITY_VISIBLE_AUDIT_ACTIONS)(
      '"%s" is written by production code',
      (action) => {
        expect(haystack).toContain(`'${action}'`);
      },
    );
  });

  /**
   * Spec 018, FR-065 / plan §9 — the financial actions.
   *
   * The allow-list may only name actions that have a writer, and finance
   * actions ship slice by slice. So the registry lists the whole FR-065 set,
   * and only the actions of RELEASED slices are allow-listed (and therefore
   * subject to the writer scan above).
   */
  describe('finance actions (FR-065)', () => {
    // One to one with spec.md FR-065 and plan.md §9. Permission changes use the
    // existing RBAC audit and have no finance action.
    const FR_065 = [
      'finance.expense.created',
      'finance.expense.voided',
      'finance.expense.reversed',
      'finance.expense.paid',
      'finance.treasury.transfer',
      'finance.treasury.adjustment.proposed',
      'finance.treasury.adjustment.approved',
      'finance.treasury.adjustment.rejected',
      'finance.cash_close.submitted',
      'finance.cash_close.approved',
      'finance.cash_close.rejected',
      'finance.compensation.agreement.created',
      'finance.compensation.adjustment',
      'finance.compensation.payout.requested',
      'finance.compensation.payout.executed',
      'finance.compensation.payout.rejected',
      'finance.period.closed',
      'finance.period.reopened',
      'finance.settings.updated',
      'invoice.voided',
      'finance.treasury.opening_balance',
      'finance.treasury.matched',
      'finance.treasury.unmatched',
      'finance.compensation.opening_balance',
      'finance.expense.category.changed',
      'finance.expense.recurring_rule.changed',
      // cash register shifts (not in FR-065; added with the shift lifecycle)
      'finance.cash_shift.opened',
      'finance.cash_shift.closed',
      'finance.cash_shift.variance_recorded',
      'finance.cash_shift.variance_approved',
      'finance.cash_shift.variance_rejected',
    ];

    it('the registry lists exactly the FR-065 actions', () => {
      expect([...ALL_FINANCE_ACTIVITY_ACTIONS].sort()).toEqual([...FR_065].sort());
    });

    it('every finance action belongs to a release slice from 2 to 7', () => {
      for (const action of ALL_FINANCE_ACTIVITY_ACTIONS) {
        const slice = FINANCE_ACTIVITY_ACTION_SLICES[action];
        expect(slice).toBeGreaterThanOrEqual(2);
        expect(slice).toBeLessThanOrEqual(7);
      }
    });

    it('only the actions of released slices are allow-listed', () => {
      for (const action of ALL_FINANCE_ACTIVITY_ACTIONS) {
        const released = FINANCE_ACTIVITY_ACTION_SLICES[action] <= RELEASED_FINANCE_SLICE;
        expect(isActivityVisible(action)).toBe(released);
      }
      expect([...RELEASED_FINANCE_ACTIVITY_ACTIONS].sort()).toEqual(
        ALL_FINANCE_ACTIVITY_ACTIONS.filter(
          (a) => FINANCE_ACTIVITY_ACTION_SLICES[a] <= RELEASED_FINANCE_SLICE,
        ).sort(),
      );
    });

    it('slice 7 releases the invoice void, the treasury / settings, expense, cash-close, compensation and month-close actions (their writers ship with them)', () => {
      expect(RELEASED_FINANCE_SLICE).toBe(7);
      expect([...RELEASED_FINANCE_ACTIVITY_ACTIONS].sort()).toEqual(
        [
          'invoice.voided',
          'finance.treasury.transfer',
          'finance.treasury.adjustment.proposed',
          'finance.treasury.adjustment.approved',
          'finance.treasury.adjustment.rejected',
          'finance.treasury.opening_balance',
          'finance.treasury.matched',
          'finance.treasury.unmatched',
          'finance.settings.updated',
          'finance.expense.created',
          'finance.expense.voided',
          'finance.expense.reversed',
          'finance.expense.paid',
          'finance.expense.category.changed',
          'finance.expense.recurring_rule.changed',
          'finance.cash_close.submitted',
          'finance.cash_close.approved',
          'finance.cash_close.rejected',
          'finance.cash_shift.opened',
          'finance.cash_shift.closed',
          'finance.cash_shift.variance_recorded',
          'finance.cash_shift.variance_approved',
          'finance.cash_shift.variance_rejected',
          'finance.compensation.agreement.created',
          'finance.compensation.adjustment',
          'finance.compensation.payout.requested',
          'finance.compensation.payout.executed',
          'finance.compensation.payout.rejected',
          'finance.compensation.opening_balance',
          'finance.period.closed',
          'finance.period.reopened',
        ].sort(),
      );
    });

    it('no finance action name can carry payee bank details or patient data', () => {
      for (const action of ALL_FINANCE_ACTIVITY_ACTIONS) {
        expect(action).not.toMatch(/iban|bank|patient|phone|email|card/i);
      }
    });

    it('the self-approval marker is a metadata KEY (the feed exposes key names only)', () => {
      expect(SELF_APPROVED_KEY).toBe('selfApproved');
    });
  });
});
