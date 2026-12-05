import type { ExecutionContext } from '@nestjs/common';

/**
 * DI token through which the global `JwtAuthGuard` reaches the patient access guard
 * (`modules/patient-auth`). A token rather than a class import keeps the staff auth module free of
 * any dependency on the patient module. Absent (e.g. the auth module's own guard instance), a
 * patient route is refused: fail closed.
 */
export const PATIENT_ACCESS_GUARD = Symbol('PATIENT_ACCESS_GUARD');

export interface PatientAccessGuardLike {
  canActivate(context: ExecutionContext): Promise<boolean>;
}
