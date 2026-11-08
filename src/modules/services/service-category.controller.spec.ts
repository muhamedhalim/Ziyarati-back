import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ServiceCategoryController } from './service-category.controller';

/**
 * The category directory is a unified, read-only catalogue: clinics may only
 * select / deselect entries. No create / rename / delete route may exist, so
 * a direct request falls through to Nest's 404.
 */
describe('ServiceCategoryController — read-only directory', () => {
  const proto = ServiceCategoryController.prototype as unknown as Record<
    string,
    unknown
  >;
  const routes = Object.getOwnPropertyNames(proto)
    .filter((n) => n !== 'constructor')
    .map((n) => ({
      handler: n,
      method: Reflect.getMetadata(METHOD_METADATA, proto[n] as object) as
        | RequestMethod
        | undefined,
      path: Reflect.getMetadata(PATH_METADATA, proto[n] as object) as
        | string
        | undefined,
    }))
    .filter((r) => r.method !== undefined);

  it('exposes only list, detail and selection', () => {
    expect(
      routes
        .map((r) => `${RequestMethod[r.method as RequestMethod]} ${r.path}`)
        .sort(),
    ).toEqual(['GET /', 'GET :id', 'POST selection']);
    expect(routes).toHaveLength(3);
  });

  it('has no POST-create, PATCH or DELETE handler', () => {
    for (const r of routes) {
      expect(r.method).not.toBe(RequestMethod.PATCH);
      expect(r.method).not.toBe(RequestMethod.PUT);
      expect(r.method).not.toBe(RequestMethod.DELETE);
      if (r.method === RequestMethod.POST) expect(r.path).toBe('selection');
    }
  });
});
