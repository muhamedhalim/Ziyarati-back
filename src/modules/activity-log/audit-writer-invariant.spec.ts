import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * D-02 ratchet (architecture audit 2026-12, task 3.2). New code writes
 * `audit_logs` through `writeAuditLog` (or `ActivityAuditService.record`), so
 * every row has the same shape and every failed write is logged the same way.
 * The files below still save audit rows themselves; the list may only shrink.
 */
const SRC_ROOT = join(__dirname, '..', '..');

const DIRECT_WRITERS_BASELINE: Record<string, string> = {
  'modules/activity-log/audit-writer.ts': 'the shared core itself',
  'modules/platform/platform-admin-audit.service.ts':
    'writes inside the caller transaction (manager repository); platform scope',
  'modules/auth/auth.service.ts': 'pending: auth audit rows',
  'modules/auth/permissions.service.ts': 'pending: RBAC audit rows',
  'modules/auth/roles.service.ts': 'pending: role mutation audit rows',
  'modules/campaigns/campaign-dlq.service.ts': 'pending: DLQ replay audit',
  'modules/guest-chat/guest-session.service.ts':
    'pending: guest conversion audit',
  'modules/nphies/test-support/claim-harness.ts': 'test-support harness',
  'modules/staff/staff-access.service.ts': 'pending: staff access audit',
  'modules/staff/staff.service.ts': 'pending: staff audit',
  'modules/subscription-billing/feature-catalog.service.ts':
    'pending: feature catalog audit',
  'modules/whatsapp/whatsapp-dlq.service.ts': 'pending: DLQ replay audit',
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (full.endsWith('.ts') && !full.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/** True when the code (comments ignored) saves or inserts audit_logs rows itself. */
export function writesAuditLogsDirectly(text: string): boolean {
  const code = text.replace(/^\s*(\/\/|\*).*$/gm, '');
  return /auditLogs?\.(save|insert)\(|auditLogRepo\.(save|insert)\(|getRepository\(AuditLog\)/.test(
    code,
  );
}

describe('audit_logs writers go through writeAuditLog (D-02)', () => {
  it('detects a direct write and ignores a comment (control)', () => {
    expect(writesAuditLogsDirectly('await this.auditLogs.save(row);')).toBe(
      true,
    );
    expect(
      writesAuditLogsDirectly(' * a hand-rolled `auditLogs.save(...)`'),
    ).toBe(false);
  });

  it('no new file writes audit_logs rows itself', () => {
    const direct = listSourceFiles(join(SRC_ROOT, 'modules'))
      .filter((f) => writesAuditLogsDirectly(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC_ROOT, f).replace(/\\/g, '/'))
      .sort();
    expect(direct).toEqual(Object.keys(DIRECT_WRITERS_BASELINE).sort());
  });
});
