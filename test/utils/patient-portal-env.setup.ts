/**
 * Spec 022 (T080) — turns the patient-portal features ON for the scenario suite in
 * `test/patient-portal/`. MUST be the first import of the spec, so the values land in `process.env`
 * before `ConfigModule.forRoot()` validates it (same pattern as the other `*-env.setup.ts` files).
 *
 * Every feature ships default-off (env.validation.ts); the suite proves the ON behaviour. The
 * default-off behaviour is proved by the unit specs of each flag.
 *
 * The SMS edge stays the no-network `noop` provider: its test-only sink (`NODE_ENV=test`) is how
 * the suite reads the code a real handset would receive. Nothing here talks to Unifonic or AWS.
 */
process.env.PATIENT_OTP_ENABLED = 'true';
process.env.PATIENT_PORTAL_ENABLED = 'true';
process.env.PUBLIC_REVIEWS_ENABLED = 'true';
process.env.ATTRIBUTION_ENABLED = 'true';
process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'true';
process.env.SMS_PROVIDER = 'noop';
process.env.SMS_ALLOWED_COUNTRY_CODES = 'SA';
// Throwaway secrets, long enough for the validator; used only inside this test process. The staff
// secrets are filled only when the local `.env` leaves them empty, and must differ from the patient ones.
process.env.JWT_ACCESS_SECRET ||= 'e2e-staff-access-secret-0123456789abcdef0123456789abcdef';
process.env.JWT_REFRESH_SECRET ||= 'e2e-staff-refresh-secret-0123456789abcdef0123456789abcde';
process.env.PATIENT_JWT_ACCESS_SECRET ??= 'e2e-patient-access-secret-0123456789abcdef0123456789';
process.env.PATIENT_JWT_REFRESH_SECRET ??= 'e2e-patient-refresh-secret-0123456789abcdef012345678';
process.env.PATIENT_OTP_PEPPER ??= 'e2e-patient-otp-pepper-0123456789abcdef0123456789abcd';
// Booking emails/WhatsApp go nowhere; keep the queue out of the picture.
process.env.EMAIL_SYNC = 'true';
