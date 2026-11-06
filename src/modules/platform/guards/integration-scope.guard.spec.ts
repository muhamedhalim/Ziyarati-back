import { Reflector } from '@nestjs/core';

import { IntegrationScopeGuard } from './integration-scope.guard';
import { INTEGRATION_SCOPE } from '../integration-scopes.constants';
import { ErrorCode } from '../../../common/errors';
import {
  createMockReflector,
  createMockExecutionContext,
} from '../../../../test/utils/mock-factories';

describe('IntegrationScopeGuard', () => {
  let guard: IntegrationScopeGuard;
  let reflector: ReturnType<typeof createMockReflector>;
  let apiLogs: { record: jest.Mock };

  beforeEach(() => {
    reflector = createMockReflector();
    apiLogs = { record: jest.fn().mockResolvedValue(undefined) };
    guard = new IntegrationScopeGuard(reflector as unknown as Reflector, apiLogs as never);
  });

  it('allows a route with no @RequireScopes metadata', () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);
    expect(
      guard.canActivate(createMockExecutionContext({ user: undefined })),
    ).toBe(true);
  });

  it('throws UNAUTHORIZED when no principal is present', () => {
    reflector.getAllAndOverride.mockReturnValue([INTEGRATION_SCOPE.SERVICES_READ]);
    expect(() => guard.canActivate(createMockExecutionContext({ user: undefined }))).toThrow(
      expect.objectContaining({ code: ErrorCode.UNAUTHORIZED }),
    );
  });

  it('allows a key that carries every required scope', () => {
    reflector.getAllAndOverride.mockReturnValue([INTEGRATION_SCOPE.SERVICES_READ]);
    const ctx = createMockExecutionContext({
      user: { id: 'apikey:k1', tenantId: 't1', roles: [], permissions: [INTEGRATION_SCOPE.SERVICES_READ] },
    });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('rejects a key missing a required scope', () => {
    reflector.getAllAndOverride.mockReturnValue([INTEGRATION_SCOPE.CUSTOMERS_READ]);
    const ctx = createMockExecutionContext({
      user: { id: 'apikey:k1', tenantId: 't1', roles: [], permissions: [INTEGRATION_SCOPE.SERVICES_READ] },
    });
    expect(() => guard.canActivate(ctx)).toThrow(
      expect.objectContaining({ code: ErrorCode.FORBIDDEN }),
    );
  });

  it('requires ALL scopes when multiple are declared', () => {
    reflector.getAllAndOverride.mockReturnValue([
      INTEGRATION_SCOPE.SERVICES_READ,
      INTEGRATION_SCOPE.STAFF_READ,
    ]);
    const ctx = createMockExecutionContext({
      user: { id: 'apikey:k1', tenantId: 't1', roles: [], permissions: [INTEGRATION_SCOPE.SERVICES_READ] },
    });
    expect(() => guard.canActivate(ctx)).toThrow(
      expect.objectContaining({ code: ErrorCode.FORBIDDEN }),
    );
  });

  // BUG-14: the interceptor runs after guards, so a refused partner call never reached api_logs.
  describe('denial observability', () => {
    const denied = (over: Record<string, unknown> = {}) =>
      createMockExecutionContext({
        user: { id: 'apikey:k1', tenantId: 't1', roles: [], permissions: [INTEGRATION_SCOPE.SERVICES_READ] },
        method: 'GET',
        path: '/api/v1/integrations/customers',
        route: { path: '/api/v1/integrations/customers' },
        ip: '10.0.0.9',
        ...over,
      });

    beforeEach(() => reflector.getAllAndOverride.mockReturnValue([INTEGRATION_SCOPE.CUSTOMERS_READ]));

    it('records a 403 row against the key and its tenant, then still refuses', () => {
      expect(() => guard.canActivate(denied())).toThrow(expect.objectContaining({ code: ErrorCode.FORBIDDEN }));
      expect(apiLogs.record).toHaveBeenCalledWith('t1', {
        endpoint: '/api/v1/integrations/customers',
        method: 'GET',
        statusCode: 403,
        ipAddress: '10.0.0.9',
        apiKeyId: 'k1',
      });
    });

    it('writes at most one row per key and route per minute', () => {
      for (let i = 0; i < 5; i++) expect(() => guard.canActivate(denied())).toThrow();
      expect(apiLogs.record).toHaveBeenCalledTimes(1);
      expect(() => guard.canActivate(denied({ path: '/x', route: { path: '/x' } }))).toThrow();
      expect(apiLogs.record).toHaveBeenCalledTimes(2);
    });

    it('never changes the response when the log write fails', () => {
      apiLogs.record.mockRejectedValue(new Error('db down'));
      expect(() => guard.canActivate(denied())).toThrow(expect.objectContaining({ code: ErrorCode.FORBIDDEN }));
    });

    it('does not log a successful call', () => {
      reflector.getAllAndOverride.mockReturnValue([INTEGRATION_SCOPE.SERVICES_READ]);
      expect(guard.canActivate(denied())).toBe(true);
      expect(apiLogs.record).not.toHaveBeenCalled();
    });
  });
});
