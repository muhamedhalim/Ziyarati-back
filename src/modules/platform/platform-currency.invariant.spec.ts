import * as fs from 'node:fs';
import * as path from 'node:path';

import { platformBillingCurrency } from './platform-currency';
import { SettingKey } from './settings.registry';

/**
 * Owner decision D6 (2026-12-16): the platform's billing currency and each
 * clinic's own currency are two independent sources of truth. This spec keeps
 * them from leaking into each other.
 */
const SRC = path.resolve(__dirname, '..', '..');

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'migrations' ? [] : files(full);
    return full.endsWith('.ts') && !full.endsWith('.spec.ts') ? [full] : [];
  });
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');
const all = files(SRC).map((f) => ({
  file: rel(f),
  text: fs.readFileSync(f, 'utf8'),
}));

/** Modules that handle the PLATFORM's money (what it bills clinics, its sales staff). */
const PLATFORM_MONEY = [
  'modules/subscription-billing/',
  'modules/billing-upgrades/',
  'modules/platform-sales/',
];

describe('platform currency vs clinic currency (D6)', () => {
  it('the platform setting is read only through platformBillingCurrency()', () => {
    const direct = all
      .filter(({ file }) => file !== 'modules/platform/platform-currency.ts')
      .filter(({ file }) => file !== 'modules/platform/settings.registry.ts')
      .filter(({ text }) =>
        /getTyped<[^>]*>\(\s*SettingKey\.DEFAULT_CURRENCY/.test(text),
      )
      .map(({ file }) => file);
    expect(direct).toEqual([]);
  });

  it('platform money code never reads a clinic currency', () => {
    const leaks = all
      .filter(({ file }) => PLATFORM_MONEY.some((p) => file.startsWith(p)))
      .filter(({ text }) =>
        /clinicCurrencyOrDefault|DEFAULT_TENANT_CURRENCY|ts\.currency|tenant_settings\.currency/.test(
          text,
        ),
      )
      .map(({ file }) => file);
    expect(leaks).toEqual([]);
  });

  it('clinic money code never falls back to the platform currency', () => {
    const leaks = all
      .filter(({ file }) => !PLATFORM_MONEY.some((p) => file.startsWith(p)))
      .filter(({ file }) => !file.startsWith('modules/platform/'))
      .filter(({ file }) => !file.startsWith('modules/platform-finance/'))
      .filter(({ text }) => text.includes('platformBillingCurrency('))
      .map(({ file }) => file);
    expect(leaks).toEqual([]);
  });
});

describe('platformBillingCurrency', () => {
  it('reads the billing setting (in the caller transaction) and normalises it', async () => {
    const getTyped = jest.fn().mockResolvedValue(' usd ');
    const manager = {} as never;
    await expect(platformBillingCurrency({ getTyped }, manager)).resolves.toBe(
      'USD',
    );
    expect(getTyped).toHaveBeenCalledWith(SettingKey.DEFAULT_CURRENCY, manager);
  });
});
