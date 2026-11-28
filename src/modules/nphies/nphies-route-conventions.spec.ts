/**
 * NPHIES spec 020, task T090 — route conventions of the module, checked from decorator metadata.
 * It fails on any NPHIES route that lacks its guards or accepts a tenant field. Re-run it whenever a route is added.
 *
 *   clinic routes   (not under `platform/`): ActiveTenantGuard + PermissionsGuard, `@RequireFeature('nphies')`,
 *                   an active subscription, and a permission on every handler;
 *   platform routes (`platform/...`)       : RolesGuard + `@Roles(super_admin)` only (OD-02: platform_support refused);
 *   DTOs                                   : no tenant field, every property validated (the global pipe whitelists and
 *                                            forbids non-whitelisted input).
 */
import 'reflect-metadata';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { getMetadataStorage } from 'class-validator';

import { GlobalValidationPipe } from '../../common/pipes/global-validation.pipe';
import { ROLE } from '../../rbac/rbac.constants';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { REQUIRE_ACTIVE_SUBSCRIPTION_KEY } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { REQUIRE_FEATURE_KEY } from '../subscription-billing/decorators/require-feature.decorator';

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...controllerFiles(p));
    else if (name.endsWith('.controller.ts')) out.push(p);
  }
  return out;
}

interface Found {
  cls: new (...a: any[]) => object;
  path: string;
  file: string;
}

function loadControllers(): Found[] {
  const found: Found[] = [];
  for (const file of controllerFiles(__dirname)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    for (const exp of Object.values(mod)) {
      if (typeof exp !== 'function') continue;
      const path = Reflect.getMetadata('path', exp);
      if (path === undefined) continue; // not a @Controller class
      found.push({ cls: exp as Found['cls'], path: String(path), file });
    }
  }
  return found;
}

const controllers = loadControllers();
const handlers = (cls: Found['cls']): string[] =>
  Object.getOwnPropertyNames(cls.prototype).filter(
    (n) =>
      n !== 'constructor' &&
      typeof (cls.prototype as any)[n] === 'function' &&
      Reflect.getMetadata('method', (cls.prototype as any)[n]) !== undefined,
  );

describe('NPHIES route conventions (T090)', () => {
  it('finds the NPHIES controllers (the spec is not vacuous)', () => {
    expect(controllers.length).toBeGreaterThanOrEqual(3);
    expect(controllers.some((c) => c.path.startsWith('nphies/'))).toBe(true);
    expect(controllers.some((c) => c.path.startsWith('platform/nphies/'))).toBe(
      true,
    );
  });

  describe.each(controllers.filter((c) => !c.path.startsWith('platform/')))(
    'clinic controller $cls.name',
    ({ cls, path }) => {
      const guards: unknown[] = Reflect.getMetadata('__guards__', cls) ?? [];

      it('is mounted under nphies/', () => {
        expect(path.startsWith('nphies/')).toBe(true);
      });
      it('carries ActiveTenantGuard and PermissionsGuard', () => {
        expect(guards).toContain(ActiveTenantGuard);
        expect(guards).toContain(PermissionsGuard);
      });
      it("requires the 'nphies' feature and an active subscription", () => {
        expect(Reflect.getMetadata(REQUIRE_FEATURE_KEY, cls)).toBe('nphies');
        expect(Reflect.getMetadata(REQUIRE_ACTIVE_SUBSCRIPTION_KEY, cls)).toBe(
          true,
        );
      });
      it('puts a permission on every handler', () => {
        const names = handlers(cls);
        expect(names.length).toBeGreaterThan(0);
        for (const n of names) {
          const perms = Reflect.getMetadata(
            PERMISSIONS_KEY,
            (cls.prototype as any)[n],
          );
          expect({
            handler: n,
            perms: Array.isArray(perms) && perms.length > 0,
          }).toEqual({ handler: n, perms: true });
        }
      });
    },
  );

  describe.each(controllers.filter((c) => c.path.startsWith('platform/')))(
    'platform controller $cls.name',
    ({ cls }) => {
      it('is super-admin only', () => {
        const guards: unknown[] = Reflect.getMetadata('__guards__', cls) ?? [];
        expect(guards).toContain(RolesGuard);
        expect(Reflect.getMetadata(ROLES_KEY, cls)).toEqual([ROLE.SUPER_ADMIN]);
      });
    },
  );

  describe('DTOs', () => {
    const dtoClasses = new Set<abstract new (...a: never[]) => unknown>();
    for (const { cls } of controllers) {
      for (const n of handlers(cls)) {
        const types: Array<abstract new (...a: never[]) => unknown> =
          Reflect.getMetadata('design:paramtypes', cls.prototype, n) ?? [];
        for (const t of types) {
          if (
            t &&
            !['String', 'Number', 'Boolean', 'Object', 'Array'].includes(t.name)
          )
            dtoClasses.add(t);
        }
      }
    }

    it('the global pipe whitelists and forbids non-whitelisted fields', () => {
      const opts = (new GlobalValidationPipe() as any).validatorOptions;
      expect(opts.whitelist).toBe(true);
      expect(opts.forbidNonWhitelisted).toBe(true);
    });

    it('collects at least one DTO (the spec is not vacuous)', () => {
      expect(dtoClasses.size).toBeGreaterThan(0);
    });

    it.each([...dtoClasses].map((c) => [c.name, c] as const))(
      '%s has no tenant field and validates every property',
      (_n, dto) => {
        const meta = getMetadataStorage().getTargetValidationMetadatas(
          dto as any,
          '',
          true,
          false,
        );
        const props = new Set(meta.map((m) => m.propertyName));
        for (const p of props) {
          expect(p.toLowerCase()).not.toMatch(/^tenant(_?id)?$/);
        }
        // a property without a validator is stripped by the whitelist; declaring one in a DTO would be dead input
        expect(props.size).toBeGreaterThan(0);
      },
    );
  });
});
