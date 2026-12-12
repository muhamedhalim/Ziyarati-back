import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Settings audit 2026-12-11 (T-11): a patient is shown the currency bookings are
 * CHARGED in (`tenant_settings.currency`, see `readBookingSettings`), never the
 * tenant's separate `default_currency` on its own. Pinned statically because
 * every public query builds its SELECT list by hand.
 */
describe('public pages show the charged currency', () => {
  const source = readFileSync(
    join(__dirname, 'public-discovery.service.ts'),
    'utf8',
  );

  it('defines the one currency expression, settings first', () => {
    expect(source).toContain(
      "const CLINIC_CURRENCY_SQL = `COALESCE(NULLIF(btrim(ts.currency), ''), t.default_currency)`;",
    );
  });

  it('never selects t.default_currency directly as a shown currency', () => {
    const selects = source
      .split('\n')
      .filter((l) =>
        /t\.default_currency\s+AS\s+(currency|default_currency)/.test(l),
      );
    expect(selects).toEqual([]);
  });
});
