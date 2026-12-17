/**
 * Cache-header + `@RequireAnyPermission` WIRING — read directly off the
 * controller class (mirrors `advanced-analytics.private-cache.spec.ts`).
 * No DB, no HTTP.
 */
import 'reflect-metadata';
import { PRIVATE_CACHE_KEY } from '../../../common/http/private-cache.decorator';
import { ANY_PERMISSIONS_KEY } from '../../auth/decorators/require-any-permission.decorator';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { PatientJourneyController } from './patient-journey.controller';

function maxAgeOf(methodName: keyof PatientJourneyController) {
  return Reflect.getMetadata(
    PRIVATE_CACHE_KEY,
    PatientJourneyController.prototype[methodName],
  ) as number | undefined;
}

function permissionsOf(methodName: keyof PatientJourneyController) {
  return Reflect.getMetadata(
    ANY_PERMISSIONS_KEY,
    PatientJourneyController.prototype[methodName],
  ) as string[] | undefined;
}

describe('PatientJourneyController — decorator wiring', () => {
  it.each(['summary', 'breakdown'] as const)(
    '%s is NOT browser-cached: a check-in or consultation start must show on the next read',
    (method) => {
      // A browser max-age cannot be invalidated by the client; freshness is
      // the event-invalidated server cache's job (JourneyCacheListener).
      expect(maxAgeOf(method)).toBeUndefined();
    },
  );

  it.each(['summary', 'breakdown'] as const)(
    '%s requires analytics.dashboard.read OR analytics.reports.read',
    (method) => {
      expect(permissionsOf(method)).toEqual([
        PERMISSION.ANALYTICS_DASHBOARD_READ,
        PERMISSION.ANALYTICS_REPORTS_READ,
      ]);
    },
  );
});
