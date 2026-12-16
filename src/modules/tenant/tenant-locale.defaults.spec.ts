import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  clinicCurrencyOrDefault,
  clinicTimezoneOrDefault,
  DEFAULT_TENANT_CURRENCY,
  readClinicCurrency,
} from './tenant-locale.defaults';
import { PLATFORM_TIME_ZONE } from '../scheduling/timezone.util';

/** Audit S-01/S-02, task 2.1: one clinic currency and timezone rule. */
describe('clinic locale (task 2.1)', () => {
  it.each([
    [null, 'SAR'],
    [undefined, 'SAR'],
    ['', 'SAR'],
    ['  ', 'SAR'],
    [' aed ', 'AED'],
    ['USD', 'USD'],
  ])('currency %p → %p', (stored, expected) => {
    expect(clinicCurrencyOrDefault(stored)).toBe(expected);
  });

  it('reads the settings row on the caller manager, tenant-scoped', async () => {
    const query = jest.fn().mockResolvedValue([{ currency: 'egp' }]);
    await expect(readClinicCurrency({ query }, 't1')).resolves.toBe('EGP');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('"tenant_id" = $1'),
      ['t1'],
    );
  });

  it('a clinic with no settings row gets the clinic default', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await expect(readClinicCurrency({ query }, 't1')).resolves.toBe(
      DEFAULT_TENANT_CURRENCY,
    );
  });

  it.each([
    ['Africa/Cairo', 'Asia/Dubai', 'Asia/Dubai'],
    ['Africa/Cairo', null, 'Africa/Cairo'],
    [' Africa/Cairo ', undefined, 'Africa/Cairo'],
    ['Not/AZone', 'Also/Wrong', PLATFORM_TIME_ZONE],
    [null, null, PLATFORM_TIME_ZONE],
  ])('timezone (clinic %p, branch %p) → %p', (tenant, branch, expected) => {
    expect(clinicTimezoneOrDefault(tenant, branch)).toBe(expected);
  });

  it('no module keeps a private copy of the clinic currency read', () => {
    const src = path.resolve(__dirname, '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'migrations') walk(full);
        } else if (
          full.endsWith('.ts') &&
          !full.endsWith('.spec.ts') &&
          !full.endsWith('tenant-locale.defaults.ts') &&
          /SELECT "currency" FROM "tenant_settings"/.test(
            fs.readFileSync(full, 'utf8'),
          )
        )
          offenders.push(path.relative(src, full));
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
