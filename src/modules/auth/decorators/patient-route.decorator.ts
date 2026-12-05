import { applyDecorators, SetMetadata } from '@nestjs/common';

import { Public } from './public.decorator';

export const IS_PATIENT_ROUTE_KEY = 'isPatientRoute';
export const IS_PATIENT_SESSION_ROUTE_KEY = 'isPatientSessionRoute';

/**
 * Spec 022 — a route authenticated by a ZiyaraBooking PATIENT session, never by a staff token.
 *
 * Implies `@Public()` for the staff JWT. The global `JwtAuthGuard` then resolves the patient
 * principal from the `zb_pat` cookie right there (as it does for `@ApiKeyRoute`), so every later
 * global guard already sees it. The principal lives on `request.patient` — `request.user` is never
 * set, so no staff/tenant/super-admin code path can mistake a patient for a platform user.
 * A staff or guest credential on a patient route is a 401. `CsrfGuard` checks the patient
 * double-submit token on non-safe methods.
 */
export const PatientRoute = () =>
  applyDecorators(Public(), SetMetadata(IS_PATIENT_ROUTE_KEY, true));

/**
 * Spec 022 — a route that acts on an EXISTING patient session through its refresh cookie
 * (`/patient-auth/refresh`) while the access token may already have expired. No access token is
 * required, but `CsrfGuard` still enforces the patient double-submit token, bound to the session
 * named by the refresh cookie.
 */
export const PatientSessionRoute = () =>
  applyDecorators(Public(), SetMetadata(IS_PATIENT_SESSION_ROUTE_KEY, true));
