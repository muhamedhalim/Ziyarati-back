/**
 * Domain manifest: the backend's permission catalogue, role grants and the
 * status vocabularies the frontend renders, as one generated JSON file.
 *
 * `test/contract/domain.manifest.json` sits next to the route manifest. The
 * frontend keeps a byte-identical copy (`contract/backend-domain.json`, diffed
 * in its CI) and checks its own `PERM`, `ROLES`, status types and transition
 * map against it (`app/contract/domain-contract.test.ts`), so a slug renamed
 * or a transition changed on one side cannot drift quietly.
 *
 * This spec fails when the live constants and the committed file differ.
 * Regenerate after an intentional change with:
 *
 *   UPDATE_DOMAIN_MANIFEST=1 npx jest src/rbac/domain-manifest.spec.ts
 *
 * then copy the file to the frontend repo.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  QueueState,
} from '../entities/enums';
import { ALLOWED_TRANSITIONS } from '../modules/appointment/appointment.shared';
import {
  ALL_PERMISSIONS,
  ALL_PERMISSION_SLUGS,
  ROLE,
  ROLE_PERMISSIONS,
} from './rbac.constants';

const MANIFEST_PATH = join(
  __dirname,
  '..',
  '..',
  'test',
  'contract',
  'domain.manifest.json',
);

const sorted = (values: Iterable<string>): string[] => [...values].sort();

export function buildDomainManifest() {
  const roleGrants: Record<string, string[] | typeof ALL_PERMISSIONS> = {};
  for (const role of sorted(Object.values(ROLE))) {
    const grants = ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS];
    roleGrants[role] =
      grants === ALL_PERMISSIONS ? ALL_PERMISSIONS : sorted(new Set(grants));
  }
  const transitions: Record<string, string[]> = {};
  for (const from of sorted(Object.keys(ALLOWED_TRANSITIONS))) {
    transitions[from] = sorted(ALLOWED_TRANSITIONS[from as AppointmentStatus]);
  }
  return {
    permissions: sorted(new Set(ALL_PERMISSION_SLUGS)),
    roles: roleGrants,
    enums: {
      AppointmentStatus: sorted(Object.values(AppointmentStatus)),
      AppointmentPaymentStatus: sorted(Object.values(AppointmentPaymentStatus)),
      QueueState: sorted(Object.values(QueueState)),
    },
    appointmentTransitions: transitions,
  };
}

describe('domain manifest', () => {
  const live = JSON.stringify(buildDomainManifest(), null, 2) + '\n';

  it('matches the committed manifest (run with UPDATE_DOMAIN_MANIFEST=1 after an intentional change)', () => {
    if (process.env.UPDATE_DOMAIN_MANIFEST === '1') {
      mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
      writeFileSync(MANIFEST_PATH, live, 'utf8');
      return;
    }
    const committed = readFileSync(MANIFEST_PATH, 'utf8').replace(
      /\r\n/g,
      '\n',
    );
    if (committed !== live) {
      throw new Error(
        'The permission / role / status constants differ from test/contract/domain.manifest.json.\n' +
          'Regenerate with UPDATE_DOMAIN_MANIFEST=1 and copy the file to the frontend repo ' +
          '(contract/backend-domain.json) so its domain contract test sees the change.',
      );
    }
  });

  it('is non-trivial (the generator did not silently read nothing)', () => {
    const m = buildDomainManifest();
    expect(m.permissions.length).toBeGreaterThan(150);
    expect(Object.keys(m.roles)).toContain(ROLE.OWNER);
    expect(m.enums.AppointmentStatus).toContain(AppointmentStatus.CONFIRMED);
  });
});
