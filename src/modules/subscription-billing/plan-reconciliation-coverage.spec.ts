import * as fs from 'fs';
import * as path from 'path';

/**
 * Every handler a LOCKED clinic may reach to reduce its usage, listed on purpose.
 * Adding `@AllowForPlanReconciliation` to a route opens it past the paywall, so
 * it has to be written down here too.
 */
const OPEN_FOR_RECONCILIATION: Record<string, string[]> = {
  'ai/ai-knowledge-base.controller.ts': ['DELETE :id', 'GET', 'GET :id'],
  'ai/ai-training-file.controller.ts': [
    'DELETE :id',
    'GET',
    'GET :id',
    'GET :id/text',
  ],
  // The one POST: a branch with upcoming appointments cannot be removed.
  'appointment/appointment.controller.ts': ['GET', 'POST :id/cancel'],
  'crm/customer-file.controller.ts': ['DELETE :fileId', 'GET', 'GET :fileId'],
  'crm/customer.controller.ts': ['DELETE :id', 'GET', 'GET :id', 'GET search'],
  // The one PUT: it only removes assignments while reconciling.
  'staff/staff-assignments.controller.ts': [
    'GET :id/branches',
    'PUT :id/branches',
  ],
  'staff/staff.controller.ts': ['DELETE :id', 'GET', 'GET :id'],
  'tenant/branch.controller.ts': ['DELETE :id', 'GET', 'GET :id'],
  'whatsapp/whatsapp-account.controller.ts': [
    'DELETE :id',
    'GET',
    'GET :id',
    'GET :id/connection-status',
  ],
};

const MODULES_DIR = path.join(__dirname, '..');

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controllerFiles(full, out);
    else if (entry.name.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

describe('routes open to a locked clinic that is reducing usage', () => {
  it('are exactly the reviewed list', () => {
    const found: Record<string, string[]> = {};
    for (const file of controllerFiles(MODULES_DIR)) {
      const source = fs.readFileSync(file, 'utf8');
      const marks = source.match(/@AllowForPlanReconciliation\(/g)?.length ?? 0;
      if (marks === 0) continue;
      const routes = [
        ...source.matchAll(
          /@AllowForPlanReconciliation\([^)]*\)\s*@(Get|Post|Put|Patch|Delete)\((?:'([^']*)')?\)/g,
        ),
      ].map(([, verb, route]) =>
        route ? `${verb.toUpperCase()} ${route}` : verb.toUpperCase(),
      );
      // A mark placed anywhere else (a class, a different order) is not listed
      // by the pattern above, so it fails here instead of passing unseen.
      expect({ file, routes: routes.length }).toEqual({ file, routes: marks });
      found[path.relative(MODULES_DIR, file).split(path.sep).join('/')] =
        routes.sort();
    }
    expect(found).toEqual(OPEN_FOR_RECONCILIATION);
  });
});
