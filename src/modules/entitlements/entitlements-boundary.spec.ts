import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Audit P-06: the entitlement API (feature registry, usage metrics, access
 * decision, @RequireFeature / @RequireActiveSubscription / @NoEntitlementRequired
 * / @AdmitFeatureGrant) lives in `entitlements/`, so a module that only gates
 * access no longer depends on billing. This ratchet keeps it that way: the
 * modules below still import billing internals (services, guards, entities);
 * a module NOT on the list must take what it needs from `entitlements/`.
 * Shrink the list as modules stop importing billing; never grow it without a
 * reason in review.
 */
const STILL_IMPORTS_BILLING = new Set([
  'ai',
  'ai-realtime',
  'appointment',
  'auth',
  'billing-upgrades',
  'campaigns',
  'clinic-dashboard',
  'crm',
  'data-governance',
  'email',
  'guest-chat',
  'integration-platform',
  'notifications',
  'nphies',
  'patient-actions',
  'patient-portal',
  'payments',
  'platform',
  'platform-ai-monitoring',
  'platform-dashboard',
  'platform-finance',
  'platform-sales',
  'platform-support',
  'platform-usage',
  'public-discovery',
  'resource-pricing',
  'staff',
  'tenant',
  'whatsapp',
  'workflow',
  'zatca',
]);

const MODULES = join(__dirname, '..');
const BILLING_IMPORT = /from '(?:\.\.?\/)+(?:modules\/)?subscription-billing\//;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith('.ts') && !full.endsWith('.spec.ts') ? [full] : [];
  });
}

function modulesImportingBilling(): Set<string> {
  const out = new Set<string>();
  for (const file of sources(MODULES)) {
    const mod = relative(MODULES, file).split(sep)[0];
    if (mod === 'subscription-billing') continue;
    if (BILLING_IMPORT.test(readFileSync(file, 'utf8'))) out.add(mod);
  }
  return out;
}

describe('entitlements boundary (audit P-06)', () => {
  const importing = modulesImportingBilling();

  it('no new module imports subscription-billing (use entitlements/)', () => {
    expect([...importing].filter((m) => !STILL_IMPORTS_BILLING.has(m))).toEqual(
      [],
    );
  });

  it('the allow-list names only modules that still import billing', () => {
    expect([...STILL_IMPORTS_BILLING].filter((m) => !importing.has(m))).toEqual(
      [],
    );
  });

  it('entitlements/ itself does not depend on billing', () => {
    const offenders = sources(__dirname).filter((f) =>
      BILLING_IMPORT.test(readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
