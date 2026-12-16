/**
 * Moved to `core/auth/authenticated-user.interface.ts`: `core/` (tenant
 * context, branch scope) reads the principal, and `core/` must not depend on
 * a feature module. This re-export keeps the old import path working.
 *
 * @deprecated Import from `core/auth/authenticated-user.interface` in new code.
 */
export type { AuthenticatedUser } from '../../../core/auth/authenticated-user.interface';
