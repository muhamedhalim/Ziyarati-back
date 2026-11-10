import { RolesService } from './roles.service';

/** F-39: administrative permissions the caller lacks block a catalogue-role assignment. */
function svc(rolePerms: string[]) {
  const roles: any = {
    findOne: jest.fn(async () => ({
      id: 'r1',
      slug: 'x',
      is_system: true,
      tenant: null,
      rolePermissions: rolePerms.map((slug) => ({ permission: { slug } })),
    })),
  };
  const s = new RolesService(
    roles,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return s;
}

describe('RolesService.assertCatalogueRoleGrantable (F-39)', () => {
  const role: any = { id: 'r1', slug: 'x' };

  it('lets a Manager assign a role that only differs in non-administrative permissions', async () => {
    const s = svc(['appointments.payment.collect', 'appointments.read']);
    await expect(
      s.assertCatalogueRoleGrantable(role, 't1', [
        'staff.manage',
        'appointments.read',
      ]),
    ).resolves.toBeUndefined();
  });

  it('does not treat reserved clinical permissions as escalation (Doctor and Nurse are system roles built on them)', async () => {
    const s = svc(['clinical.records.read', 'clinical.records.nursing', 'appointments.read']);
    await expect(
      s.assertCatalogueRoleGrantable(role, 't1', ['staff.manage', 'appointments.read']),
    ).resolves.toBeUndefined();
  });

  it('refuses a role carrying an administrative permission the caller lacks', async () => {
    const s = svc(['payments.manage', 'appointments.read']);
    await expect(
      s.assertCatalogueRoleGrantable(role, 't1', [
        'staff.manage',
        'appointments.read',
      ]),
    ).rejects.toMatchObject({
      message: expect.stringContaining('payments.manage'),
    });
  });

  it('allows it when the caller holds that administrative permission', async () => {
    const s = svc(['payments.manage']);
    await expect(
      s.assertCatalogueRoleGrantable(role, 't1', ['payments.manage']),
    ).resolves.toBeUndefined();
  });

  it('does not restrict a wildcard (super admin) caller', async () => {
    const s = svc(['payments.manage']);
    await expect(
      s.assertCatalogueRoleGrantable(role, 't1', ['*']),
    ).resolves.toBeUndefined();
  });
});
