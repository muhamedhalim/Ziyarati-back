import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The staff routes are spread over several controllers that share the `staff`
 * prefix. Express matches routes in registration order, and Nest registers
 * them controller by controller in `StaffModule.controllers` order, then
 * method by method in declaration order. So a parameter route registered early
 * (`GET staff/:id`) would swallow a later literal one (`GET staff/me`): the
 * request would hit `ParseUUIDPipe` and fail with 400.
 *
 * This test rebuilds the registration order from the source and fails if any
 * route can be reached by an EARLIER route with the same method.
 */
const DIR = __dirname;

type Route = { method: string; path: string; controller: string };

function controllerOrder(): string[] {
  const mod = readFileSync(join(DIR, 'staff.module.ts'), 'utf8');
  const block = /controllers:\s*\[([^\]]*)\]/.exec(mod)?.[1] ?? '';
  return block
    .split(',')
    .map((s) => s.replace(/\/\/.*$/gm, '').trim())
    .filter(Boolean);
}

function fileOf(controller: string): string {
  const mod = readFileSync(join(DIR, 'staff.module.ts'), 'utf8');
  const m = new RegExp(`import \\{ ${controller} \\} from '\\./([^']+)';`).exec(
    mod,
  );
  if (!m) throw new Error(`no import for ${controller} in staff.module.ts`);
  return join(DIR, `${m[1]}.ts`);
}

function routesOf(controller: string): Route[] {
  const src = readFileSync(fileOf(controller), 'utf8');
  const prefix = /@Controller\('([^']*)'\)/.exec(src)?.[1] ?? '';
  const out: Route[] = [];
  const re = /@(Get|Post|Put|Patch|Delete)\((?:'([^']*)')?\)/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const path = [prefix, m[2] ?? ''].filter(Boolean).join('/');
    out.push({ method: m[1].toUpperCase(), path, controller });
  }
  return out;
}

function matcher(path: string): RegExp {
  const body = path
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg))
    .join('/');
  return new RegExp(`^${body}$`);
}

/** A concrete URL for `path`, with every parameter filled in. */
function sample(path: string): string {
  return path
    .split('/')
    .map((seg) => (seg.startsWith(':') ? 'x' : seg))
    .join('/');
}

describe('staff controllers: registration order', () => {
  const order = controllerOrder();
  const routes = order.flatMap(routesOf);

  it('reads the controllers and their routes', () => {
    expect(order).toEqual(
      expect.arrayContaining(['StaffController', 'StaffSelfController']),
    );
    expect(routes.length).toBeGreaterThan(30);
  });

  it('no route is shadowed by an earlier route with the same method', () => {
    const shadowed: string[] = [];
    routes.forEach((later, j) => {
      for (const earlier of routes.slice(0, j)) {
        if (earlier.method !== later.method) continue;
        if (earlier.path === later.path) continue;
        if (matcher(earlier.path).test(sample(later.path))) {
          shadowed.push(
            `${later.method} /${later.path} (${later.controller}) is caught by /${earlier.path} (${earlier.controller})`,
          );
        }
      }
    });
    expect(shadowed).toEqual([]);
  });

  it('control: the check catches `:id` registered before `me`', () => {
    const earlier = matcher('staff/:id');
    expect(earlier.test(sample('staff/me'))).toBe(true);
  });
});
