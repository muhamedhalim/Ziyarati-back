import { AiToolDefinition } from '../providers/ai-provider.interface';
import { BOOKING_STEP_ORDER } from './whatsapp-booking/whatsapp-booking.state';

/**
 * The WhatsApp booking toolset — one tool per step of the state machine in
 * `whatsapp-booking/whatsapp-booking.state.ts`, enforced by
 * `WhatsappBookingToolHandler`.
 *
 * Same safety model as the website assistant's `select_*` tools
 * (`ai-public-booking-tools.constants.ts`), which this mirrors:
 *  - no tenant/clinic argument anywhere: the clinic is the WhatsApp number's own;
 *  - every `booking_select_*` validates against live data, and only for the
 *    step the conversation has actually reached — a later step is refused
 *    until every earlier one is complete;
 *  - `booking_confirm` takes NO ids: branch, service, doctor, time and the
 *    insurance answer all come from the recorded, re-validated selection, and
 *    it books only after the patient answered a review in an EARLIER message.
 */
export const AI_WHATSAPP_BOOKING_TOOL = {
  GET_OPTIONS: 'booking_get_options',
  SET_LOCATION: 'booking_set_location',
  SELECT_BRANCH: 'booking_select_branch',
  SELECT_CATEGORY: 'booking_select_category',
  SELECT_SERVICE: 'booking_select_service',
  SELECT_DOCTOR: 'booking_select_doctor',
  SELECT_SLOT: 'booking_select_slot',
  SET_INSURANCE: 'booking_set_insurance',
  REVIEW: 'booking_review',
  CONFIRM: 'booking_confirm',
  START_OVER: 'booking_start_over',
} as const;

export type AiWhatsappBookingToolName =
  (typeof AI_WHATSAPP_BOOKING_TOOL)[keyof typeof AI_WHATSAPP_BOOKING_TOOL];

export const WHATSAPP_BOOKING_TOOL_NAMES = new Set<string>(
  Object.values(AI_WHATSAPP_BOOKING_TOOL),
);

const NO_ARGS = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
} as const;

const idArg = (name: string, description: string) => ({
  type: 'object',
  additionalProperties: false,
  properties: { [name]: { type: 'string', description } },
  required: [name],
});

export const AI_WHATSAPP_BOOKING_TOOLS: AiToolDefinition[] = [
  {
    name: AI_WHATSAPP_BOOKING_TOOL.GET_OPTIONS,
    description:
      'THE booking tool to start with and to call whenever you are unsure what comes next. Returns the CURRENT step of the booking (the server decides it, not you) and the ONLY options the patient may choose from at that step, read live from the database: cities, then this clinic\'s branches, then main service categories, then the services of the chosen category, then the doctors who perform the chosen service, then real free times, then the insurance question, then the ID number. ' +
      'Show exactly these options (by name, never ids) and ask ONE short question. Never offer anything that is not in the result. ' +
      'Pass `step` only to show an EARLIER step again because the patient wants to change it. At the SLOT step pass `date` (YYYY-MM-DD from the context block) for a specific day.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        step: {
          type: 'string',
          enum: [...BOOKING_STEP_ORDER],
          description:
            'Optional. An earlier step to show again (e.g. BRANCH to change branch). Omit for the current step.',
        },
        date: {
          type: 'string',
          description: 'SLOT step only: a specific day, YYYY-MM-DD.',
        },
        daysAhead: {
          type: 'integer',
          description: 'SLOT step only: days to search from `date` (default 7, max 14).',
        },
      },
      required: [],
    },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SET_LOCATION,
    description:
      "Step LOCATION (only when booking_get_options asks for it): record the patient's city — a `cityId` from the LOCATION options — or, when the patient shared a WhatsApp location pin, its `latitude`/`longitude` (the nearest branch city is used). Clears any branch chosen before.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cityId: { type: 'string', description: 'City id from the LOCATION options.' },
        latitude: { type: 'number', description: 'From a shared location pin.' },
        longitude: { type: 'number', description: 'From a shared location pin.' },
      },
      required: [],
    },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SELECT_BRANCH,
    description:
      'Step BRANCH: record the branch the patient chose — an id from the BRANCH options. Choosing a branch LOCKS it: categories, services, doctors and times are then this branch\'s only. Later choices the new branch also offers are kept; the result says which (`kept`).',
    parameters: idArg('branchId', 'Branch id from the BRANCH options.'),
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SELECT_CATEGORY,
    description:
      'Step CATEGORY: record the main service category the patient chose — an id from the CATEGORY options. The result lists the services of that category only.',
    parameters: idArg('categoryId', 'Category id from the CATEGORY options.'),
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SELECT_SERVICE,
    description:
      'Record the service the patient wants, AS SOON AS they name it — even before a branch or category is chosen; it is remembered and its category is filled in. Pass `serviceId` from the SERVICE options, or `serviceName` (the patient\'s words) when you have no id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        serviceId: {
          type: 'string',
          description: 'Service id from the SERVICE options.',
        },
        serviceName: {
          type: 'string',
          description:
            'The service as the patient named it, when no id is listed for it.',
        },
      },
      required: [],
    },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SELECT_DOCTOR,
    description:
      'Step DOCTOR: record the doctor the patient chose — an id from the DOCTOR options. The result lists that doctor\'s real free times.',
    parameters: idArg('staffId', 'Doctor id from the DOCTOR options.'),
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SELECT_SLOT,
    description:
      'Step SLOT: record the time the patient chose — the `startAt` of a slot from the SLOT options, exactly as returned. The backend re-checks it is still free; a time you composed is refused.',
    parameters: idArg('startAt', 'Slot startAt, ISO-8601, exactly as returned.'),
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.SET_INSURANCE,
    description:
      "Step INSURANCE: record the patient's yes/no answer to whether they will use health insurance for this visit — also when they mention it earlier. Ask it in the patient's own language. If the INSURANCE options show an answer on file, confirm it instead of asking cold. When nothing else is missing, the result already contains the booking review.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hasInsurance: {
          type: 'boolean',
          description: "The patient's answer.",
        },
      },
      required: ['hasInsurance'],
    },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.REVIEW,
    description:
      'Step REVIEW: re-checks the whole booking against the database and returns the summary to show the patient (clinic, branch, service, doctor, date and time, price, insurance, ID). Show it briefly and ask them to confirm. Do NOT call booking_confirm in the same reply — wait for their answer.',
    parameters: { ...NO_ARGS },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
    description:
      'Step CONFIRM: creates the appointment, ONLY after the patient replied yes to the review in a later message. Takes no arguments — everything comes from the reviewed selection. Never say the booking is done unless this returns success.',
    parameters: { ...NO_ARGS },
  },
  {
    name: AI_WHATSAPP_BOOKING_TOOL.START_OVER,
    description:
      'Clears the whole booking being assembled (branch, category, service, doctor, time, insurance answer; an ID number already given is kept) so the patient starts again. Only when the patient asks to start over.',
    parameters: { ...NO_ARGS },
  },
];

/** The tools that change the booking state: the pinned context block is rebuilt after each. */
export const WHATSAPP_BOOKING_MUTATING_TOOLS: string[] = [
  AI_WHATSAPP_BOOKING_TOOL.GET_OPTIONS,
  AI_WHATSAPP_BOOKING_TOOL.SET_LOCATION,
  AI_WHATSAPP_BOOKING_TOOL.SELECT_BRANCH,
  AI_WHATSAPP_BOOKING_TOOL.SELECT_CATEGORY,
  AI_WHATSAPP_BOOKING_TOOL.SELECT_SERVICE,
  AI_WHATSAPP_BOOKING_TOOL.SELECT_DOCTOR,
  AI_WHATSAPP_BOOKING_TOOL.SELECT_SLOT,
  AI_WHATSAPP_BOOKING_TOOL.SET_INSURANCE,
  AI_WHATSAPP_BOOKING_TOOL.REVIEW,
  AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
  AI_WHATSAPP_BOOKING_TOOL.START_OVER,
];
