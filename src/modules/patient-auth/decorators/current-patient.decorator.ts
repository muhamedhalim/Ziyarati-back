import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import { AppError, ErrorCode } from '../../../common/errors';
import type { PatientPrincipal } from '../patient-auth.constants';

/**
 * The verified patient on a `@PatientRoute()` handler (`request.patient`). Throws if absent, so a
 * handler can never run with an undefined patient by a wiring mistake.
 */
export const CurrentPatient = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PatientPrincipal => {
    const req = ctx.switchToHttp().getRequest<{ patient?: PatientPrincipal }>();
    if (!req.patient) throw new AppError(ErrorCode.UNAUTHORIZED);
    return req.patient;
  },
);
