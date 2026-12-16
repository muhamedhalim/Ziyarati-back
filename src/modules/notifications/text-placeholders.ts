import {
  WHATSAPP_TEMPLATE_VARIABLE_SOURCE as SRC,
  WhatsappTemplateVariableSource,
} from '../whatsapp/whatsapp.constants';

/**
 * The one definition of the named-placeholder grammar a free-text (email)
 * notification body may use, and of the names it accepts (architecture audit
 * 2026-12, D-03). The variable resolver fills these names and the link policy
 * decides which patient links a body asks for; both read them from here, so a
 * new alias cannot be fillable but invisible to the link check, or the reverse.
 *
 * WhatsApp's numeric `{{1}}` body grammar is Meta's and stays in
 * `whatsapp/template-variables.util.ts`; SMS keeps its strict registry in
 * `sms/sms-templates.ts`.
 */

/**
 * Names mapped to the SAME closed source vocabulary a WhatsApp binding uses.
 * Both the source key itself (`patient_name`) and the camelCase spellings the
 * template editor has always shown (`{{customerName}}`, `{cancelUrl}`) are
 * accepted.
 */
export const TEXT_PLACEHOLDER_SOURCES: Readonly<
  Record<string, WhatsappTemplateVariableSource>
> = {
  patient_name: SRC.PATIENT_NAME,
  patientName: SRC.PATIENT_NAME,
  customer_name: SRC.PATIENT_NAME,
  customerName: SRC.PATIENT_NAME,
  patient_first_name: SRC.PATIENT_FIRST_NAME,
  firstName: SRC.PATIENT_FIRST_NAME,
  clinic_name: SRC.CLINIC_NAME,
  clinicName: SRC.CLINIC_NAME,
  branch_name: SRC.BRANCH_NAME,
  branchName: SRC.BRANCH_NAME,
  doctor_name: SRC.DOCTOR_NAME,
  doctorName: SRC.DOCTOR_NAME,
  appointment_date: SRC.APPOINTMENT_DATE,
  appointmentDate: SRC.APPOINTMENT_DATE,
  date: SRC.APPOINTMENT_DATE,
  appointment_time: SRC.APPOINTMENT_TIME,
  appointmentTime: SRC.APPOINTMENT_TIME,
  time: SRC.APPOINTMENT_TIME,
  cancel_url: SRC.CANCEL_URL,
  cancelUrl: SRC.CANCEL_URL,
  reschedule_url: SRC.RESCHEDULE_URL,
  rescheduleUrl: SRC.RESCHEDULE_URL,
  review_url: SRC.REVIEW_URL,
  reviewUrl: SRC.REVIEW_URL,
};

/**
 * `{{name}}` (always a placeholder) or `{name}` (a placeholder only when
 * known). Global: use it with `matchAll` / `replace`, never `exec` / `test`.
 */
export const TEXT_PLACEHOLDER =
  /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Every placeholder name written in `text`, in either spelling. */
export function textPlaceholderNames(text?: string | null): Set<string> {
  const names = new Set<string>();
  if (!text) return names;
  for (const m of text.matchAll(TEXT_PLACEHOLDER)) names.add(m[1] ?? m[2]);
  return names;
}
