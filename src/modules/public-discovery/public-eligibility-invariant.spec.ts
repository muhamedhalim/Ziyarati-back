import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  CLINIC_HAS_PLATFORM_ACCESS,
  VISIBLE_WHILE_LOCKED,
  clinicIsMarketplaceApproved,
  eligibleClinicSql,
  isListingApprovalEnforced,
} from './public-eligibility';

/**
 * Spec 022 (T031, FR-L004, scenario 13) — no public path may offer a clinic whose marketplace
 * listing is not APPROVED. The marketplace-exposure predicate is restated in several modules
 * (research R10), so this spec keeps a new restatement from forgetting the listing gate:
 *
 *  1. every SQL template literal that checks `public_booking_enabled` (the marker of a query that
 *     offers a clinic to the public) also calls `clinicIsMarketplaceApproved(`;
 *  2. every file that uses `CLINIC_HAS_PLATFORM_ACCESS` (the other half of that predicate) also
 *     uses the listing gate, unless it is listed in `NOT_MARKETPLACE_EXPOSURE` with a reason.
 */
const SRC_ROOT = join(__dirname, '..', '..');

/** Paths that use the platform-access fragment but do not offer a clinic to the public. */
const NOT_MARKETPLACE_EXPOSURE: Record<string, string> = {
  'modules/campaigns/campaign-scheduled-launch.service.ts':
    "Launches a clinic's own scheduled campaigns to its own customers; nothing is offered on the marketplace.",
  'modules/public-discovery/public-eligibility.ts': 'Defines both fragments.',
};

/**
 * Files whose queries READ `public_booking_enabled` to report it, not to offer a clinic: the listing
 * readiness checklist (`BOOKING_ENABLED`) and the admin's read-only context for one clinic.
 */
const READS_THE_TOGGLE_ONLY: Record<string, string> = {
  'modules/marketplace-listing/listing-readiness.service.ts':
    'The readiness checklist reports whether the clinic switched public booking on.',
  'modules/marketplace-listing/marketplace-listing.service.ts':
    'The super-admin detail view shows the toggle as read-only context.',
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'migrations') continue; // history: written once, never re-run against new rules
      out.push(...listSourceFiles(full));
    } else if (full.endsWith('.ts') && !full.endsWith('.spec.ts'))
      out.push(full);
  }
  return out;
}

/** 1-based lines of template literals that check `public_booking_enabled` without the listing gate. */
export function ungatedPublicQueries(source: string): number[] {
  // Blank out comments (keeping line breaks, so line numbers hold): JSDoc uses backticks for code
  // spans, which would otherwise pair with the real template literals.
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const text = source
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^[ \t]*\/\/.*$/gm, blank);
  const hits: number[] = [];
  const re = /`[^`]*`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const literal = m[0];
    if (!/\bpublic_booking_enabled\b/.test(literal)) continue;
    if (literal.includes('clinicIsMarketplaceApproved(')) continue;
    hits.push(text.slice(0, m.index).split('\n').length);
  }
  return hits;
}

/** Calls `eligibleClinic()` imported from the discovery shared module. */
function usesSharedEligibleClinic(text: string): boolean {
  return (
    /import \{[^}]*\beligibleClinic\b[^}]*\} from '\.\/public-discovery\.shared'/.test(
      text,
    ) && /\beligibleClinic\(\)/.test(text)
  );
}

const key = (file: string) => relative(SRC_ROOT, file).split(sep).join('/');

describe('Spec 022 — the marketplace listing gate is on every public clinic query', () => {
  const files = listSourceFiles(SRC_ROOT).map((f) => ({
    file: f,
    text: readFileSync(f, 'utf8'),
  }));

  it('every public query that checks public_booking_enabled also checks the listing', () => {
    const violations: string[] = [];
    for (const { file, text } of files) {
      if (key(file) in READS_THE_TOGGLE_ONLY) continue;
      for (const line of ungatedPublicQueries(text))
        violations.push(`${key(file)}:${line}`);
    }
    expect(violations).toEqual([]);
  });

  it('every file using CLINIC_HAS_PLATFORM_ACCESS also applies the listing gate (or is allow-listed)', () => {
    const missing = files
      .filter(({ text }) => text.includes('CLINIC_HAS_PLATFORM_ACCESS'))
      // `eligibleClinicSql(` (audit S-07) applies the listing gate itself, and
      // so does the discovery units' `eligibleClinic()`, which is
      // `eligibleClinicSql({ lock: 'visible' })` in public-discovery.shared.ts
      // (audit P-02 split the discovery service over several files).
      .filter(
        ({ text }) =>
          !text.includes('clinicIsMarketplaceApproved(') &&
          !text.includes('eligibleClinicSql(') &&
          !usesSharedEligibleClinic(text),
      )
      .map(({ file }) => key(file))
      .filter((k) => !(k in NOT_MARKETPLACE_EXPOSURE));
    expect(missing).toEqual([]);
  });

  it('the shared eligibleClinic() wrapper is the gated helper', () => {
    const shared = files.find(
      ({ file }) =>
        key(file) === 'modules/public-discovery/public-discovery.shared.ts',
    );
    expect(shared?.text).toMatch(
      /export const eligibleClinic = \(\): string =>\s*eligibleClinicSql\(\{ lock: 'visible' \}\);/,
    );
  });

  it('the allow-list names only files that exist and still need the exception', () => {
    for (const path of Object.keys(NOT_MARKETPLACE_EXPOSURE)) {
      const entry = files.find(({ file }) => key(file) === path);
      expect(entry).toBeDefined();
      expect(entry!.text.includes('CLINIC_HAS_PLATFORM_ACCESS')).toBe(true);
    }
  });

  // Audit S-07 (task 2.5): the predicate is written once, in `eligibleClinicSql`.
  // A query that offers a clinic calls it; only the toggle's reporters read the
  // column themselves.
  it('only public-eligibility.ts spells out the public_booking_enabled gate', () => {
    const restated = files
      .filter(({ file }) => !(key(file) in READS_THE_TOGGLE_ONLY))
      .filter(({ file }) => key(file) !== 'modules/public-discovery/public-eligibility.ts')
      .filter(({ text }) =>
        /COALESCE\(ts\.public_booking_enabled, false\) = true/.test(
          text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, ''),
        ),
      )
      .map(({ file }) => key(file));
    expect(restated).toEqual([]);
  });

  it('the detector flags an ungated public query and accepts a gated one', () => {
    const ungated =
      'q(`SELECT 1 FROM tenants t WHERE COALESCE(ts.public_booking_enabled, false) = true`)';
    const gated =
      'q(`SELECT 1 FROM tenants t WHERE COALESCE(ts.public_booking_enabled, false) = true AND ${clinicIsMarketplaceApproved()}`)';
    expect(ungatedPublicQueries(ungated)).toEqual([1]);
    expect(ungatedPublicQueries(gated)).toEqual([]);
  });
});

describe('eligibleClinicSql — one predicate, two lock policies (S-07)', () => {
  it('visible: shown while locked, explicitly', () => {
    const sql = eligibleClinicSql({ lock: 'visible' });
    expect(sql).toContain(VISIBLE_WHILE_LOCKED);
    expect(sql).not.toContain(CLINIC_HAS_PLATFORM_ACCESS);
  });

  it('bookable: the platform-access lock applies', () => {
    const sql = eligibleClinicSql({ lock: 'bookable' });
    expect(sql).toContain(CLINIC_HAS_PLATFORM_ACCESS);
    expect(sql).not.toContain(VISIBLE_WHILE_LOCKED);
  });

  it.each(['visible', 'bookable'] as const)('%s: every other condition is present', (lock) => {
    const sql = eligibleClinicSql({ lock });
    for (const part of [
      "t.approval_status = 'APPROVED'",
      't.is_active = true',
      't.deleted_at IS NULL',
      'COALESCE(ts.public_booking_enabled, false) = true',
      clinicIsMarketplaceApproved(),
    ])
      expect(sql).toContain(part);
  });
});

describe('clinicIsMarketplaceApproved — one switch', () => {
  const original = process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
  afterEach(() => {
    if (original === undefined)
      delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
    else process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = original;
  });

  it('renders TRUE while the flag is off or unset, so every query is exactly today’s', () => {
    delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
    expect(isListingApprovalEnforced()).toBe(false);
    expect(clinicIsMarketplaceApproved()).toBe('TRUE');
    process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'false';
    expect(clinicIsMarketplaceApproved()).toBe('TRUE');
  });

  it('requires an APPROVED listing row for the aliased tenant when the flag is on', () => {
    process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'true';
    const sql = clinicIsMarketplaceApproved('tt');
    expect(sql).toContain('clinic_marketplace_listings');
    expect(sql).toContain('cml.tenant_id = tt.id');
    expect(sql).toContain("cml.status = 'APPROVED'");
  });
});
