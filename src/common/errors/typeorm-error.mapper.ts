import { QueryFailedError } from 'typeorm';
import { AppError } from './app-error';
import { ErrorCode } from './error-code';

/**
 * Shape of the underlying `pg` driver error carried by a QueryFailedError.
 * All fields are optional/untyped at the TypeORM level, so we read defensively.
 */
interface PgDriverError {
  code?: string; // SQLSTATE
  detail?: string;
  constraint?: string;
  table?: string;
  column?: string;
}

// PostgreSQL SQLSTATE codes we translate explicitly.
const PG = {
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  NOT_NULL_VIOLATION: '23502',
  CHECK_VIOLATION: '23514',
  EXCLUSION_VIOLATION: '23P01', // EXCLUDE constraint (e.g. overlapping appointment)
  INVALID_TEXT_REPRESENTATION: '22P02', // e.g. malformed uuid / bad enum value
  DEADLOCK_DETECTED: '40P01', // the server aborted this transaction to break a lock cycle
} as const;

/**
 * The `EXCLUDE USING gist` constraint that physically forbids two active
 * appointments for the same staff member from overlapping (see the
 * `AppointmentNoOverlap` migration). Named here because it is the one
 * exclusion constraint that maps to a dedicated error code rather than the
 * generic CONFLICT.
 */
const APPOINTMENT_OVERLAP_CONSTRAINT = 'appointments_no_overlap';

/**
 * Friendly, client-safe messages keyed by DB constraint name. This is the ONLY
 * place a constraint name maps to a public message — the constraint name itself
 * is never sent to the client. Add entries as new constraints appear.
 */
const CONSTRAINT_MESSAGES: Record<string, string> = {
  // D7 — global active-user email uniqueness (GlobalUserEmailUniqueness
  // migration). Replaces two dead names (`uq_user_tenant_email`,
  // `uq_superadmin_email`) that no migration in this tree ever created — the
  // real pre-migration constraint is the TypeORM-generated hash below, kept
  // mapped to the same message during the migration -> deploy window (mirrors
  // the FND-040/M-01 customers-email precedent two lines down).
  uq_user_email_global: 'This email is already in use',
  UQ_7346b08032078107fce81e014f6: 'This email is already in use', // pre-migration shape
  uq_role_tenant_slug: 'A role with this slug already exists',
  [APPOINTMENT_OVERLAP_CONSTRAINT]:
    'This time slot was just booked for the selected staff member. Please choose another time.',
  // FND-040/M-01: both mapped to the SAME tenant-scoped message so the
  // client-visible error is identical regardless of which shape fires during
  // the migration → backend deploy window — the new constraint
  // (UQ_customers_tenant_email) once the migration has run, or the old
  // global one (its literal name — a TypeORM-generated hash, not a
  // hand-written identifier) beforehand. Its definition was later
  // tightened by CrmCustomerSoftDeleteAwareUniqueness1730059000000 (now
  // scoped to live rows only, `WHERE "deleted_at" IS NULL`) but the NAME —
  // and therefore this mapping — did not change.
  UQ_customers_tenant_email: 'A customer with this email already exists',
  UQ_8536b8b85c06969f84f0c098b03: 'A customer with this email already exists',
  // CustomerNationalId1730053000000 — partial unique index (national_id is
  // optional, only enforced once a value is set). Later tightened by
  // CrmCustomerSoftDeleteAwareUniqueness1730059000000 to also require
  // `"deleted_at" IS NULL` (a soft-deleted customer's national_id is free to
  // reuse) — again, same name, so this mapping is unchanged.
  UQ_customers_tenant_national_id:
    'A customer with this ID number already exists',
  // F-20: the same rule on the blind index, once identifiers are encrypted.
  UQ_customers_tenant_national_id_bidx:
    'A customer with this ID number already exists',
  // FND-032/M-04: a second concurrent request lost the race to open a new
  // invoice for a subscription that already has one OPEN.
  UQ_sub_invoice_open_per_subscription:
    'This subscription already has an open invoice. Pay or resolve it before requesting another.',
  // Spec 014 (Clinic Platform Completion) — T155/T156 (US9, FR-W013). A
  // patient may hold at most one ACTIVE (WAITING or OFFERED) waitlist entry
  // per service — refused by the database (partial unique index), not an
  // application pre-check, since a pre-check would race two concurrent
  // creates for the same (tenant, customer, service).
  UQ_waitlist_entries_active_dup:
    'This patient is already on the waitlist for this service.',
  // Spec 014 (Clinic Platform Completion) — T168 (US10, FR-Q005). Checking in
  // the same appointment twice must not create a second queue entry —
  // refused by the database (partial unique index over LIVE states), not an
  // application pre-check, since a pre-check would race two concurrent
  // check-ins for the same appointment.
  UQ_queue_entries_appointment_live: 'This appointment is already checked in.',
};

/**
 * True when `error` is a Postgres UNIQUE violation (SQLSTATE 23505). Lets a
 * caller distinguish "lost an insert race / duplicate key" from other failures
 * without depending on `instanceof QueryFailedError` details at each call site.
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error as unknown as PgDriverError).code === PG.UNIQUE_VIOLATION
  );
}

/**
 * True when `error` is a Postgres deadlock abort (SQLSTATE 40P01). The server has
 * already rolled the whole transaction back, so re-running it from the start is
 * safe — and is what the PostgreSQL manual prescribes. Concurrent writers racing
 * into the same `EXCLUDE` window (`appointments_no_overlap`) can surface as this
 * instead of 23P01, because each waits on the other's uncommitted row.
 */
export function isDeadlockDetected(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error as unknown as PgDriverError).code === PG.DEADLOCK_DETECTED
  );
}

/**
 * Converts a TypeORM QueryFailedError into a clean AppError. The original error
 * is preserved as `cause` for server-side logging; no SQL, table, or constraint
 * detail leaks into the resulting client message or `publicContext`. Every
 * branch attaches the raw SQLSTATE/constraint/table/column to `internalContext`
 * instead — visible only in logs (via `AllExceptionsFilter.writeLog`), never in
 * the API response.
 */
export function mapTypeOrmError(error: QueryFailedError): AppError {
  const driver = error as unknown as PgDriverError;

  /** Diagnostic detail for logs only — never touches the client. */
  const internalContext = (
    extra?: Record<string, unknown>,
  ): Record<string, unknown> => ({
    sqlState: driver.code,
    constraint: driver.constraint,
    table: driver.table,
    column: driver.column,
    detail: driver.detail,
    ...extra,
  });

  switch (driver.code) {
    case PG.UNIQUE_VIOLATION:
      return new AppError(ErrorCode.UNIQUE_VIOLATION, {
        message: driver.constraint
          ? CONSTRAINT_MESSAGES[driver.constraint]
          : undefined,
        internalContext: internalContext(),
        cause: error,
      });

    case PG.EXCLUSION_VIOLATION:
      // Overlapping appointment caught by `appointments_no_overlap` (the race
      // backstop). Surface a clean 409 so the client can re-pick a time.
      //
      // The appointment constraint gets its OWN code: losing a booking race is
      // a specific, retryable outcome a client should handle differently from a
      // generic conflict (refresh the slots, re-pick a time) — and differently
      // again from STAFF_NOT_AVAILABLE, which means the window was never
      // bookable. Any future exclusion constraint keeps the generic CONFLICT
      // until it is deliberately given a code of its own.
      if (driver.constraint === APPOINTMENT_OVERLAP_CONSTRAINT) {
        return new AppError(ErrorCode.SLOT_ALREADY_BOOKED, {
          message: CONSTRAINT_MESSAGES[driver.constraint],
          internalContext: internalContext(),
          cause: error,
        });
      }
      return new AppError(ErrorCode.CONFLICT, {
        message: driver.constraint
          ? (CONSTRAINT_MESSAGES[driver.constraint] ??
            'The selected time is no longer available')
          : 'The selected time is no longer available',
        internalContext: internalContext(),
        cause: error,
      });

    case PG.FOREIGN_KEY_VIOLATION:
      return new AppError(ErrorCode.FOREIGN_KEY_VIOLATION, {
        internalContext: internalContext(),
        cause: error,
      });

    case PG.NOT_NULL_VIOLATION:
      return new AppError(ErrorCode.NOT_NULL_VIOLATION, {
        // Column == API field name, safe to surface; helps the caller fix input.
        message: driver.column
          ? `Required field "${driver.column}" is missing`
          : undefined,
        publicContext: driver.column ? { field: driver.column } : undefined,
        internalContext: internalContext(),
        cause: error,
      });

    case PG.INVALID_TEXT_REPRESENTATION:
      return new AppError(ErrorCode.BAD_REQUEST, {
        message: 'One or more values have an invalid format',
        internalContext: internalContext(),
        cause: error,
      });

    case PG.CHECK_VIOLATION:
      return new AppError(ErrorCode.BAD_REQUEST, {
        message: 'A value violates a data constraint',
        internalContext: internalContext(),
        cause: error,
      });

    default:
      // Unknown DB failure — generic message, full detail goes to logs only.
      return new AppError(ErrorCode.DATABASE_ERROR, {
        internalContext: internalContext(),
        cause: error,
      });
  }
}
