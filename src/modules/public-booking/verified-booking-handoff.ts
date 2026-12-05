/**
 * Spec 022 (T042, contract `public-booking-v2.md` §3) — the AI chat's hand-off to a verified
 * booking.
 *
 * With `PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT=true`, the marketplace assistant no longer
 * books for a guest itself: once the selection is complete, `book_public_appointment` returns
 * {@link VERIFY_TO_CONFIRM} and the realtime `ai:done` carries a {@link BookingHandoffPayload}, so
 * the marketplace opens its booking sheet at the patient step on the SAME server-side selection
 * (the chat conversation is the booking session). The patient then confirms through
 * `POST /patient/bookings/confirm` after an OTP sign-in.
 *
 * Read per call (not cached) so a flag flip needs no restart, as with the listing gate.
 */
export function aiBookingRequiresVerifiedPatient(): boolean {
  return process.env.PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT === 'true';
}

export const VERIFY_TO_CONFIRM = 'VERIFY_TO_CONFIRM' as const;

/** Names only — no ids, prices or anything the visitor did not already choose. */
export interface BookingHandoffSelection {
  clinicName: string | null;
  serviceNames: string[];
  doctorName: string | null;
  startAt: string | null;
}

export interface BookingHandoffPayload {
  outcome: typeof VERIFY_TO_CONFIRM;
  selection: BookingHandoffSelection;
}
