import {
  inferIdentityDocumentType,
  type IdentityDocumentType,
} from '../../common/validators/identity-document';
import { toAsciiDigits } from '../../common/validators/digits';
import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';
import { normalizePersonName } from '../../common/utils/person-name.util';
import type {
  AiSession,
  StoredPatientIdentity,
} from '../ai-orchestrator/ai-channel.constants';

/**
 * The patient's National ID / Iqama in an AI booking — ONE implementation for
 * the website assistant and the WhatsApp assistant.
 *
 * THE MODEL NEVER HANDLES THE NUMBER. It asks for it; the patient types it; the
 * server takes it out of the message before anything else sees that message
 * (`AiExecutionService.beginTurn`), keeps it encrypted on the conversation
 * session, and reads it back when the booking is created. No booking tool has an
 * argument for it. So the number is not in the prompt, the chat history, the
 * tool-call ledger, the embedding request or a log, and the model cannot alter,
 * invent or repeat it.
 *
 * Format only (10 digits, first digit 1 or 2), the project-wide rule of
 * `identity-document.ts`: it does not prove the number belongs to this person.
 */

/** What the stored chat, the timeline and the model see in place of the number. */
export const IDENTITY_PLACEHOLDER = '[ID number provided]';
/** Two different numbers in one message: neither is taken, the patient is asked again. */
export const IDENTITY_AMBIGUOUS_PLACEHOLDER = '[more than one ID number given]';

/** An unused number is ignored after this long, and asked for again. */
export const PATIENT_IDENTITY_TTL_MS = 24 * 60 * 60 * 1000;

export interface PatientIdentity {
  type: IdentityDocumentType;
  number: string;
}

/**
 * Ten digits starting with 1 or 2, typed together or in groups ("1 234 567 890",
 * "1098-765-432"). Not a phone with a country code, not part of a longer number,
 * a decimal, a reference code or a date (date groups are two digits long).
 */
const IDENTITY_IN_TEXT =
  /(?:(?<![\p{L}\p{N}+./_])|(?<=(?<![\p{L}\p{N}])(?:id|iqama)))(?<!(?:\+|\b00)\d{1,3}[ -]?)(?<!\d[ -])(?:[12]\d{9}|[12]\d{0,3}(?:([ -])\d{3,4})(?:\1\d{3,4})+(?![ -]\d))(?![\p{L}\p{N}_]|[./]\d)/giu;

/** Takes every identity number out of `text`; `identity` is set when exactly one was given. */
export function extractPatientIdentity(text: string): {
  text: string;
  identity?: PatientIdentity;
} {
  // `toAsciiDigits` maps one character to one character, so positions line up.
  const ascii = toAsciiDigits(text);
  const found: { start: number; end: number; number: string }[] = [];
  for (const m of ascii.matchAll(IDENTITY_IN_TEXT)) {
    const number = m[0].replace(/\D/g, '');
    if (number.length !== 10) continue;
    found.push({ start: m.index, end: m.index + m[0].length, number });
  }
  if (found.length === 0) return { text };

  const distinct = new Set(found.map((f) => f.number));
  const placeholder =
    distinct.size === 1 ? IDENTITY_PLACEHOLDER : IDENTITY_AMBIGUOUS_PLACEHOLDER;
  let out = '';
  let cursor = 0;
  for (const f of found) {
    out += text.slice(cursor, f.start) + placeholder;
    cursor = f.end;
  }
  out += text.slice(cursor);

  const number = found[0].number;
  const type = inferIdentityDocumentType(number);
  return distinct.size === 1 && type
    ? { text: out, identity: { type, number } }
    : { text: out };
}

/** The session value for a captured number: encrypted exactly as `customers.national_id` is. */
export function sealPatientIdentity(
  identity: PatientIdentity,
  now: Date = new Date(),
): StoredPatientIdentity {
  return {
    type: identity.type,
    number: encryptedFieldTransformer.to(identity.number) as string,
    at: now.toISOString(),
  };
}

/** The captured number, or `undefined` when there is none, it expired or cannot be read. */
export function readPatientIdentity(
  session: AiSession,
  now: number = Date.now(),
): PatientIdentity | undefined {
  const stored = session.patientIdentity;
  if (!stored?.number) return undefined;
  if (!(now - new Date(stored.at).getTime() < PATIENT_IDENTITY_TTL_MS)) {
    return undefined;
  }
  try {
    const number = encryptedFieldTransformer.from(stored.number) as string;
    const type = inferIdentityDocumentType(number);
    return type ? { type, number } : undefined;
  } catch {
    // An unreadable value means "ask again", never a failed turn.
    return undefined;
  }
}

/**
 * After a booking the number itself is dropped: it is on the clinic's patient
 * record. What stays says WHICH record, so a second booking for the same person
 * at the same clinic does not ask again — and one for somebody else does.
 */
export function bookedPatientIdentity(
  type: IdentityDocumentType,
  booked: { tenantId: string; customerId: string; fullName: string },
  now: Date = new Date(),
): StoredPatientIdentity {
  return {
    type,
    at: now.toISOString(),
    bookedFor: {
      tenantId: booked.tenantId,
      customerId: booked.customerId,
      name: normalizePersonName(booked.fullName),
    },
  };
}

/** The clinic record an earlier booking in this chat already identified this person on. */
export function identifiedCustomerId(
  session: AiSession,
  tenantId: string,
  fullName: string,
  now: number = Date.now(),
): string | undefined {
  const stored = session.patientIdentity;
  const booked = stored?.bookedFor;
  if (!booked || booked.tenantId !== tenantId) return undefined;
  if (!(now - new Date(stored.at).getTime() < PATIENT_IDENTITY_TTL_MS)) {
    return undefined;
  }
  const name = normalizePersonName(fullName);
  return name && name === booked.name ? booked.customerId : undefined;
}

/** "National ID ending 1234" — enough for the patient to spot a typo, not the number. */
export function describePatientIdentity(identity: PatientIdentity): string {
  return `${identity.type === 'IQAMA' ? 'Iqama' : 'National ID'} ending ${identity.number.slice(-4)}`;
}

/** How both assistants ask for it. English: the model answers in the patient's language. */
export const ASK_FOR_IDENTITY =
  'Ask the patient for their National ID or Iqama number: 10 digits, starting with 1 (National ID) or 2 (Iqama). Never ask for a phone number, and never for a patient file or medical record number. The system records the number itself when the patient types it and hides it from you; no tool takes it, so never repeat or guess it.';

/**
 * Staff-facing note for a booking whose ID number could not be put on the file
 * it was booked on. Deliberately says neither the number nor why: the reason can
 * be that another patient's file holds it.
 */
export const IDENTITY_NOT_SAVED_NOTE =
  "The ID number given in the chat was not saved to this patient's file. Please check the patient's ID at check-in.";

/**
 * Staff-facing note for a booking placed on an existing file that carries another
 * mobile number (or none) than the one the patient booked from. The file is not
 * changed: the number on it is the clinic's record of the patient.
 */
export const otherPhoneNote = (phone: string): string =>
  `Booked by the patient from ${phone}, which is not the mobile number on this file. Please confirm the number at check-in.`;
