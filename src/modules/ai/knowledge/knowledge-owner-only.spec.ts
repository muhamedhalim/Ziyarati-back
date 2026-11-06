import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import { AiKnowledgeController } from './ai-knowledge.controller';
import { AiKnowledgeBaseController } from '../ai-knowledge-base.controller';
import { AiTrainingFileController } from '../ai-training-file.controller';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PERMISSION, ROLE, ROLE_PERMISSIONS } from '../../../rbac/rbac.constants';

/**
 * Clinic knowledge is OWNER-managed only, enforced on the server: every route
 * that adds, edits, deletes or (re)processes knowledge carries RolesGuard +
 * @Roles(OWNER). Read routes stay permission-gated only.
 */
describe('clinic knowledge — owner-only writes (server-side)', () => {
  const WRITE_PERMS = new Set<string>([
    PERMISSION.AI_KNOWLEDGE_MANAGE,
    PERMISSION.AI_TRAINING_MANAGE,
  ]);
  const controllers = [AiKnowledgeController, AiKnowledgeBaseController, AiTrainingFileController];

  const writeRoutes = controllers.flatMap((ctrl) =>
    Object.getOwnPropertyNames(ctrl.prototype)
      .filter((m) => m !== 'constructor')
      .map((m) => {
        const handler = (ctrl.prototype as unknown as Record<string, unknown>)[m] as object;
        const perms = (Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? []) as string[];
        return { ctrl: ctrl.name, method: m, handler, perms };
      })
      .filter((r) => r.perms.some((p) => WRITE_PERMS.has(p))),
  );

  it('finds every knowledge write route', () => {
    const names = writeRoutes.map((r) => `${r.ctrl}.${r.method}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'AiKnowledgeController.saveTemplate',
        'AiKnowledgeBaseController.create',
        'AiKnowledgeBaseController.update',
        'AiKnowledgeBaseController.remove',
        'AiKnowledgeBaseController.rebuild',
        'AiTrainingFileController.uploadContent',
        'AiTrainingFileController.createText',
        'AiTrainingFileController.updateText',
        'AiTrainingFileController.process',
        'AiTrainingFileController.reprocess',
        'AiTrainingFileController.remove',
      ]),
    );
  });

  it.each([0])('every write route is pinned to the OWNER role with RolesGuard', () => {
    for (const r of writeRoutes) {
      expect({ route: `${r.ctrl}.${r.method}`, roles: Reflect.getMetadata(ROLES_KEY, r.handler) }).toEqual({
        route: `${r.ctrl}.${r.method}`,
        roles: [ROLE.OWNER],
      });
      const guards = (Reflect.getMetadata(GUARDS_METADATA, r.handler) ?? []) as unknown[];
      expect(guards).toContain(RolesGuard);
    }
  });

  function ctx(roles: string[], handler: object): ExecutionContext {
    return {
      getHandler: () => handler,
      getClass: () => AiTrainingFileController,
      switchToHttp: () => ({ getRequest: () => ({ user: { roles, permissions: [...WRITE_PERMS] } }) }),
    } as unknown as ExecutionContext;
  }

  it('RolesGuard admits the owner and refuses manager / receptionist / doctor / custom roles holding the permission', () => {
    const guard = new RolesGuard(new Reflector());
    const handler = AiTrainingFileController.prototype.createText as object;
    expect(guard.canActivate(ctx([ROLE.OWNER], handler))).toBe(true);
    for (const role of [ROLE.MANAGER, ROLE.RECEPTIONIST, ROLE.DOCTOR, ROLE.BRANCH_MANAGER, 'custom_kb_editor']) {
      expect(() => guard.canActivate(ctx([role], handler))).toThrow();
    }
  });

  it('no system role other than owner (and the super-admin wildcard) holds a knowledge write permission', () => {
    for (const [role, perms] of Object.entries(ROLE_PERMISSIONS)) {
      if (role === ROLE.OWNER || !Array.isArray(perms)) continue;
      expect({ role, writes: perms.filter((p) => WRITE_PERMS.has(p)) }).toEqual({ role, writes: [] });
    }
    expect(ROLE_PERMISSIONS[ROLE.OWNER]).toEqual(
      expect.arrayContaining([PERMISSION.AI_KNOWLEDGE_MANAGE, PERMISSION.AI_TRAINING_MANAGE]),
    );
    // The manager keeps READ access to see what the AI knows.
    expect(ROLE_PERMISSIONS[ROLE.MANAGER]).toEqual(
      expect.arrayContaining([PERMISSION.AI_KNOWLEDGE_READ, PERMISSION.AI_TRAINING_READ]),
    );
  });
});
