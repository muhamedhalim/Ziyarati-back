/**
 * NPHIES spec 020, task T169 (SEC-CHK029, R-15) - every privileged NPHIES write names the audit event it leaves.
 *
 * Read from decorator metadata, so a NEW write route fails this spec until its audit event is named in the table below,
 * and a table entry whose action string has no writer (or whose writer never calls a record method) fails too. The runtime
 * behaviour of each action (one event, the acting user, ids only) is asserted next to the service that writes it
 * (`*.real-data.spec.ts`); this spec is the gate that no write route can be added without one.
 */
/* eslint-disable @typescript-eslint/no-unsafe-function-type */
import 'reflect-metadata';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const NPHIES_DIR = __dirname;
const SUPPORT_DIR = join(__dirname, '..', 'platform-support');

/** `Class.method` -> the audit action(s) the route leaves. Several when the route has several outcomes. */
const WRITE_AUDIT: Record<string, string[]> = {
  // eligibility and coverage
  'NphiesEligibilityController.start': ['nphies.eligibility.start'],
  'NphiesEligibilityController.manual': [
    'nphies.eligibility.manual_verification',
  ],
  'NphiesCoverageController.create': ['nphies.coverage.create'],
  'NphiesCoverageController.update': ['nphies.coverage.update'],
  // prior authorization
  'NphiesAuthorizationController.create': ['nphies.authorization.create'],
  'NphiesAuthorizationController.submit': ['nphies.authorization.submit'],
  'NphiesAuthorizationController.restate': ['nphies.authorization.restate'],
  'NphiesAuthorizationController.cancel': ['nphies.authorization.cancel'],
  // claims
  'NphiesClaimController.create': ['nphies.claim.create'],
  'NphiesClaimController.submit': ['nphies.claim.submit'],
  'NphiesClaimController.followUp': ['nphies.claim.follow-up'],
  'NphiesClaimController.cancel': ['nphies.claim.cancel'],
  'NphiesClaimController.statusCheck': ['nphies.claim.status-check'],
  // communication, reconciliation, notice
  'NphiesCommunicationController.respond': ['nphies.communication.send'],
  'NphiesReconciliationController.confirmReceipt': [
    'nphies.reconciliation.confirm-receipt',
  ],
  'NphiesReconciliationController.resolveMismatch': [
    'nphies.reconciliation.resolve-mismatch',
  ],
  // STALLED handling
  'NphiesStalledController.focusedPoll': ['nphies.stalled.focused-poll'],
  'NphiesStalledController.note': ['nphies.stalled.note'],
  // credentials
  'NphiesCredentialController.upload': ['nphies.credential.upload'],
  'NphiesCredentialController.activate': ['nphies.credential.activate'],
  'NphiesCredentialController.revoke': ['nphies.credential.revoke'],
  'PlatformNphiesCredentialController.revoke': ['nphies.credential.revoke'],
  // settings
  'NphiesProviderProfileController.createProfile': [
    'nphies.provider_profile.create',
  ],
  'NphiesProviderProfileController.updateProfile': [
    'nphies.provider_profile.update',
  ],
  'NphiesProviderProfileController.setBranchEnabled': [
    'nphies.provider_profile.branch_flag_changed',
  ],
  'NphiesTenantPayerController.linkTenantPayer': ['nphies.tenant_payer.link'],
  'NphiesTenantPayerController.removeTenantPayer': [
    'nphies.tenant_payer.remove',
  ],
  'NphiesCodeMappingController.mapCode': ['nphies.code_mapping.map'],
  'NphiesCodeMappingController.validateWithPayer': [
    'nphies.code_mapping.payer_validated',
  ],
  'NphiesCodeMappingController.removeMapping': ['nphies.code_mapping.remove'],
  // quarantine
  'NphiesQuarantineController.resolve': ['nphies.quarantine.resolve'],
  // platform
  'PlatformNphiesController.verifyLicence': [
    'nphies.provider_profile.licence_verified',
  ],
  'PlatformNphiesController.changeLicence': [
    'nphies.provider_profile.licence_changed',
  ],
  'PlatformNphiesController.requestProductionEnable': [
    'NPHIES_PROD_ENABLE_REQUESTED',
  ],
  'PlatformNphiesController.approveProductionEnable': [
    'NPHIES_PROD_ENABLE_APPROVED',
    'nphies.provider_profile.production_enabled',
  ],
  'PlatformNphiesController.disableProduction': [
    'nphies.provider_profile.production_disabled',
  ],
};

/**
 * Write routes that leave no audit row of their own, each with the reason. `poll` only asks NPHIES for messages already
 * addressed to the clinic (a rate-limited read-equivalent; its run is recorded in `nphies_poll_runs`).
 */
const NOT_AUDITED: Record<string, string> = {
  'NphiesPollController.checkNow':
    'read-equivalent poll, recorded as a poll run (nphies_poll_runs), rate limited per clinic',
};

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return n.endsWith('.ts') && !n.endsWith('.spec.ts') ? [p] : [];
  });

const controllerFiles = sourceFiles(NPHIES_DIR).filter((f) =>
  f.endsWith('.controller.ts'),
);

interface WriteRoute {
  key: string;
  http: string;
  path: string;
}

function writeRoutes(): WriteRoute[] {
  const out: WriteRoute[] = [];
  for (const file of controllerFiles) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    for (const cls of Object.values(mod) as Array<Function>) {
      if (
        typeof cls !== 'function' ||
        Reflect.getMetadata('path', cls) === undefined
      ) {
        continue;
      }
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        const fn = (cls.prototype as Record<string, unknown>)[name];
        const method = Reflect.getMetadata('method', fn as object);
        if (
          name === 'constructor' ||
          typeof fn !== 'function' ||
          method === undefined
        ) {
          continue;
        }
        if (method === 0) continue; // GET
        out.push({
          key: `${cls.name}.${name}`,
          http:
            ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'][method] ?? String(method),
          path: String(Reflect.getMetadata('path', cls)),
        });
      }
    }
  }
  return out;
}

describe('NPHIES audit inventory (T169)', () => {
  const routes = writeRoutes();

  it('finds the write routes (the spec is not vacuous)', () => {
    expect(routes.length).toBeGreaterThan(30);
  });

  it('every NPHIES write route is named in the table, audited or explicitly not audited with a reason', () => {
    const missing = routes
      .map((r) => r.key)
      .filter((k) => !(k in WRITE_AUDIT) && !(k in NOT_AUDITED));
    expect(missing).toEqual([]);
  });

  it('the table names no route that no longer exists', () => {
    const keys = new Set(routes.map((r) => r.key));
    const stale = [
      ...Object.keys(WRITE_AUDIT),
      ...Object.keys(NOT_AUDITED),
    ].filter((k) => !keys.has(k));
    expect(stale).toEqual([]);
  });

  it('every audit action named in the table has a writer: a source file that records it through an audit writer', () => {
    const files = [...sourceFiles(NPHIES_DIR), ...sourceFiles(SUPPORT_DIR)].map(
      (f) => ({ f, src: readFileSync(f, 'utf8') }),
    );
    const actions = [...new Set(Object.values(WRITE_AUDIT).flat())];
    const unwritten: string[] = [];
    for (const a of actions) {
      const holder = files.find(({ src }) => src.includes(`'${a}'`));
      // the constant is declared in one file and written where it is referenced; require a record call in the repo module
      const written =
        !!holder &&
        files.some(
          ({ src }) =>
            /\.record\(|m\.save\(\s*AuditLog|AuditLog\b[\s\S]{0,40}save/.test(
              src,
            ) &&
            (src.includes(`'${a}'`) ||
              Object.entries(extractConstants(holder.src)).some(
                ([ident, value]) => value === a && src.includes(ident),
              )),
        );
      if (!written) unwritten.push(a);
    }
    expect(unwritten).toEqual([]);
  });

  it('no route leaves a note-less gap: the NOT_AUDITED list stays tiny and each reason is a real sentence', () => {
    expect(Object.keys(NOT_AUDITED).length).toBeLessThanOrEqual(2);
    for (const reason of Object.values(NOT_AUDITED)) {
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it('audit action names are unique per meaning and carry no PHI-looking token', () => {
    const actions = [...new Set(Object.values(WRITE_AUDIT).flat())];
    for (const a of actions) {
      expect(a).toMatch(/^(nphies\.[a-z_]+(\.[a-z_-]+)?|NPHIES_[A-Z_]+)$/);
      expect(a).not.toMatch(/member|national|patient|diagnos|name/i);
    }
  });
});

/** `IDENT: 'value'` pairs of an `AUDIT = { ... }` constant block, so a constant reference can be traced to its value. */
function extractConstants(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /\b([A-Z_]+AUDIT)\s*=\s*\{([\s\S]*?)\}\s*as const/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const body = m[2];
    const pairs = /([A-Z_]+):\s*'([^']+)'/g;
    let p: RegExpExecArray | null;
    while ((p = pairs.exec(body))) out[`${m[1]}.${p[1]}`] = p[2];
  }
  return out;
}
