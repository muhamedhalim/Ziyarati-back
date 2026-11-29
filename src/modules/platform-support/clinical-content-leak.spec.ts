import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Spec 014 (Clinic Platform Completion) — T109 (US6, FR-H012).
 *
 * "Clinical content MUST NOT appear in any... platform-operator surface."
 * A static scan of every platform-support service file's SOURCE for the 4
 * clinical field names — proving the absence by test, not by inspection
 * alone, and (unlike inspecting one file) guarding against a FUTURE
 * platform-support file quietly starting to select one of them.
 *
 * Deliberately a text scan, not a runtime projection check: these services
 * build their responses via hand-picked column lists (see
 * `clinic-support-profile.service.ts`'s own docblock — "built by MAPPING
 * selected columns, never by serialising an entity and deleting fields"),
 * so the field name itself appearing anywhere in the file IS the signal —
 * there is no other way these services could reach `CustomerProfile`'s
 * clinical columns.
 */
describe('platform-support — no clinical field is ever selected (T109, FR-H012)', () => {
  const CLINICAL_FIELDS = ['medical_history', 'allergies', 'blood_type'];
  // 'notes' is deliberately excluded from the scan on its own — too generic
  // a word to scan as a bare string (matches unrelated things like a
  // ticket's own note fields). CustomerProfile.notes is covered by the
  // CustomerProfile-import check below instead.

  const dir = path.join(__dirname);
  const serviceFiles = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.service.ts'));

  it('found at least one platform-support service file to scan (sanity — a passing empty scan proves nothing)', () => {
    expect(serviceFiles.length).toBeGreaterThan(0);
  });

  it.each(serviceFiles)('%s selects no clinical field by name', (file) => {
    const content = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const field of CLINICAL_FIELDS) {
      expect(content).not.toContain(field);
    }
  });

  it.each(serviceFiles)(
    '%s never imports CustomerProfile (the entity carrying the clinical fields)',
    (file) => {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(content).not.toMatch(/CustomerProfile/);
    },
  );
});

/**
 * Spec 020, T174/T175 (R-21, OD-02) — the NPHIES support route. Read from decorator metadata, so a new route that skips the
 * boundary fails here.
 */
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-function-type */
describe('platform-support — NPHIES diagnostics boundary (T174, T175, OD-02)', () => {
  const {
    PlatformSupportClinicController,
  } = require('./platform-support-clinic.controller');

  const {
    PERMISSIONS_KEY,
  } = require('../auth/decorators/permissions.decorator');

  const {
    ROLE,
    ROLE_PERMISSIONS,
    PERMISSION,
  } = require('../../rbac/rbac.constants');
  const SLUG = PERMISSION.PLATFORM_SUPPORT_NPHIES_READ_DIAGNOSTICS;
  const proto = PlatformSupportClinicController.prototype;

  it('the diagnostics route is a GET that requires exactly the reserved slug', () => {
    expect(Reflect.getMetadata('method', proto.nphiesDiagnostics)).toBe(0); // RequestMethod.GET
    expect(Reflect.getMetadata('path', proto.nphiesDiagnostics)).toBe(
      ':tenantId/nphies',
    );
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, proto.nphiesDiagnostics),
    ).toEqual([SLUG]);
  });

  it('platform_support is refused: it holds neither the slug nor any permission the route requires (403)', () => {
    const grants = ROLE_PERMISSIONS[ROLE.PLATFORM_SUPPORT] as string[];
    expect(grants).not.toContain(SLUG);
    expect(grants.some((g) => g.startsWith('nphies.'))).toBe(false);
  });

  it('there is no non-GET support route that touches NPHIES', () => {
    for (const file of fs
      .readdirSync(__dirname)
      .filter((f) => f.endsWith('.controller.ts'))) {
      const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
      expect(src).not.toMatch(/@(Post|Put|Patch|Delete)\([^)]*nphies/i);
    }

    const {
      PlatformSupportActionsController,
    } = require('./platform-support-actions.controller');
    for (const name of Object.getOwnPropertyNames(
      PlatformSupportActionsController.prototype,
    )) {
      expect(name.toLowerCase()).not.toContain('nphies');
    }
  });

  it('every NPHIES clinic route refuses platform_support by permission and every platform route by role', () => {
    const grants = new Set(ROLE_PERMISSIONS[ROLE.PLATFORM_SUPPORT] as string[]);
    const root = path.join(__dirname, '..', 'nphies');
    const walk = (d: string): string[] =>
      fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap((e) =>
          e.isDirectory()
            ? walk(path.join(d, e.name))
            : e.name.endsWith('.controller.ts')
              ? [path.join(d, e.name)]
              : [],
        );
    let routes = 0;
    for (const file of walk(root)) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(file);
      for (const cls of Object.values(mod) as Array<Function>) {
        if (
          typeof cls !== 'function' ||
          Reflect.getMetadata('path', cls) === undefined
        )
          continue;
        const classPath = String(Reflect.getMetadata('path', cls));
        const classRoles: string[] | undefined = Reflect.getMetadata(
          'roles',
          cls,
        );
        for (const n of Object.getOwnPropertyNames(cls.prototype)) {
          const fn = (cls.prototype as Record<string, unknown>)[n];
          if (
            n === 'constructor' ||
            typeof fn !== 'function' ||
            Reflect.getMetadata('method', fn) === undefined
          )
            continue;
          routes += 1;
          if (classPath.startsWith('platform/')) {
            expect(classRoles).toEqual([ROLE.SUPER_ADMIN]);
          } else {
            const perms: string[] =
              Reflect.getMetadata(PERMISSIONS_KEY, fn) ?? [];
            expect(perms.length).toBeGreaterThan(0);
            // the guard needs ALL slugs: platform_support must lack at least one, in fact it lacks every one
            expect(perms.some((p) => grants.has(p))).toBe(false);
          }
        }
      }
    }
    expect(routes).toBeGreaterThan(20);
  });
});
/* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-function-type */
