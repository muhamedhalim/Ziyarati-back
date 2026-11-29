import { randomUUID } from 'node:crypto';

import {
  ContractEntry,
  ContractEnvironment,
  NPHIES_EVENTS,
  NPHIES_IDENTIFIER_SYSTEMS,
  NPHIES_TASK_ELEMENTS,
  usable,
} from '../nphies-contract.v2_7';
import {
  SerializationError,
  codeableConcept,
  dateTimeWithZone,
  identifier,
} from '../serialization';
import {
  BuiltMessage,
  FhirResource,
  buildMessageBundle,
} from './message-bundle.builder';
import { buildOrganization } from './referenced-resources.builder';

/**
 * Structural Task builder (spec 020, task T106; V2.7 §6.2.9 Table 13, §6.3.4.1; IG-CHK013).
 *
 * One builder for the three Task messages: `cancel` (event `cancel-request`), `status` (`status-check`) and `poll`
 * (`poll-request`). For `cancel` and `status` the Task's `focus.identifier` is the BUSINESS identifier of the claim or
 * authorization (never an internal id). The optional `nullify=true` input of a cancel is built only when the caller
 * passes it, and no service does until T127 (OQ-PLN-08). The poll inputs (type filters, count, period, focus) are task
 * T142, so a poll Task here carries none. The Task code system and literals are PENDING MISS-02, so they come from the
 * contract registry and are usable in `simulated` only. Pure: no I/O.
 */

export type TaskCode = 'cancel' | 'status' | 'poll';

const CODE_ENTRY: Record<TaskCode, ContractEntry> = {
  cancel: NPHIES_TASK_ELEMENTS.TASK_CANCEL,
  status: NPHIES_TASK_ELEMENTS.TASK_STATUS,
  poll: NPHIES_TASK_ELEMENTS.TASK_POLL,
};

const EVENT_ENTRY: Record<TaskCode, ContractEntry> = {
  cancel: NPHIES_EVENTS.CANCEL_REQUEST,
  status: NPHIES_EVENTS.STATUS_CHECK,
  poll: NPHIES_EVENTS.POLL_REQUEST,
};

export interface PollInputs {
  /** Message types to receive. Mutually exclusive with `excludeTypes`. */
  includeTypes?: string[];
  /** Message types NOT to receive. Mutually exclusive with `includeTypes`. */
  excludeTypes?: string[];
  /** 1 to 100. Absent = the NPHIES default; nothing is emitted. */
  count?: number;
  /** To the second, with a time zone. */
  period?: { start?: string; end?: string };
}

export const POLL_MAX_COUNT = 100;

export interface TaskRequestInput {
  environment: ContractEnvironment;
  code: TaskCode;
  senderLicence: string;
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** The business identifier of the claim or authorization. Required for `cancel` and `status`; optional for `poll` (a focused poll). */
  focusIdentifier?: { system: string; value: string };
  /** `cancel` only. Built only when `true` is passed. No service passes it until T127. */
  nullify?: boolean;
  /** `poll` only (V2.7 §6.3.4.1 Table 26). Invalid combinations are refused here, before anything is persisted. */
  poll?: PollInputs;
  /** With a time zone. Defaults to the message timestamp. */
  authoredOn?: string;
  ids?: {
    bundleId?: string;
    messageHeaderId?: string;
    taskId?: string;
    providerId?: string;
    insurerId?: string;
  };
  timestamp?: Date;
}

const urn = (id: string): string => `urn:uuid:${id}`;

export function buildTaskRequest(input: TaskRequestInput): BuiltMessage {
  if (!(['cancel', 'status', 'poll'] as string[]).includes(input.code)) {
    throw new SerializationError(
      'Task.code',
      'cancel, status or poll is required (V2.7 §6.2.9)',
    );
  }
  if (input.code === 'poll') {
    validatePollInputs(input.poll);
  } else if (!input.focusIdentifier) {
    throw new SerializationError(
      'Task.focus',
      `a ${input.code} Task needs the business identifier of its subject`,
    );
  }
  if (input.poll !== undefined && input.code !== 'poll') {
    throw new SerializationError(
      'Task.input',
      'poll inputs belong to a poll Task only',
    );
  }
  if (input.nullify !== undefined && input.code !== 'cancel') {
    throw new SerializationError(
      'Task.input',
      'nullify belongs to a cancel Task only',
    );
  }

  const ids = {
    taskId: input.ids?.taskId ?? randomUUID(),
    providerId: input.ids?.providerId ?? randomUUID(),
    insurerId: input.ids?.insurerId ?? randomUUID(),
  };
  const providerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE,
    input.environment,
  );
  const payerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE,
    input.environment,
  );
  const codeSystem = usable(
    NPHIES_TASK_ELEMENTS.TASK_CODE_SYSTEM,
    input.environment,
  );
  const codeLiteral = usable(CODE_ENTRY[input.code], input.environment);

  const provider = buildOrganization({
    id: ids.providerId,
    identifiers: [identifier(providerSystem, input.senderLicence)],
  });
  const insurer = buildOrganization({
    id: ids.insurerId,
    identifiers: [identifier(payerSystem, input.payerLicence)],
  });

  const timestamp = input.timestamp ?? new Date();
  const task: FhirResource = {
    resourceType: 'Task',
    id: ids.taskId,
    status: 'requested',
    intent: 'order',
    code: codeableConcept([{ system: codeSystem, code: codeLiteral }]),
    ...(input.focusIdentifier
      ? {
          focus: {
            identifier: identifier(
              input.focusIdentifier.system,
              input.focusIdentifier.value,
            ),
          },
        }
      : {}),
    authoredOn: dateTimeWithZone(input.authoredOn ?? timestamp.toISOString()),
    requester: { reference: urn(ids.providerId) },
    owner: { reference: urn(ids.insurerId) },
    ...(input.code === 'poll' &&
    pollInputs(input.poll, input.environment).length
      ? { input: pollInputs(input.poll, input.environment) }
      : {}),
    // The nullify input exists only when it was passed as true; `false` and absent both build nothing.
    ...(input.code === 'cancel' && input.nullify === true
      ? {
          input: [
            {
              type: codeableConcept([
                {
                  system: usable(
                    NPHIES_TASK_ELEMENTS.TASK_INPUT_TYPE_SYSTEM,
                    input.environment,
                  ),
                  code: usable(
                    NPHIES_TASK_ELEMENTS.TASK_INPUT_NULLIFY,
                    input.environment,
                  ),
                },
              ]),
              valueBoolean: true,
            },
          ],
        }
      : {}),
  };

  return buildMessageBundle({
    environment: input.environment,
    event: EVENT_ENTRY[input.code],
    senderLicence: input.senderLicence,
    destinationLicence: input.payerLicence,
    sourceEndpoint: input.sourceEndpoint,
    destinationEndpoint: input.destinationEndpoint,
    focus: task,
    resources: [provider, insurer],
    bundleId: input.ids?.bundleId,
    messageHeaderId: input.ids?.messageHeaderId,
    timestamp,
  });
}

function validatePollInputs(poll: PollInputs | undefined): void {
  if (!poll) return;
  const inc = poll.includeTypes ?? [];
  const exc = poll.excludeTypes ?? [];
  if (inc.length > 0 && exc.length > 0) {
    throw new SerializationError(
      'Task.input',
      'include and exclude message types are mutually exclusive (V2.7 §6.3.4.1)',
    );
  }
  for (const t of [...inc, ...exc]) {
    if (typeof t !== 'string' || !/^[a-z][a-z-]{1,60}$/.test(t)) {
      throw new SerializationError(
        'Task.input',
        'a message type is a lowercase event code',
      );
    }
  }
  if (new Set(inc).size !== inc.length || new Set(exc).size !== exc.length) {
    throw new SerializationError('Task.input', 'a message type is listed once');
  }
  if (
    poll.count !== undefined &&
    (!Number.isInteger(poll.count) ||
      poll.count < 1 ||
      poll.count > POLL_MAX_COUNT)
  ) {
    throw new SerializationError(
      'Task.input',
      `count is an integer from 1 to ${POLL_MAX_COUNT} (V2.7 §6.3.4.1)`,
    );
  }
  if (poll.period) {
    if (!poll.period.start && !poll.period.end) {
      throw new SerializationError(
        'Task.input',
        'a period needs a start or an end',
      );
    }
    for (const v of [poll.period.start, poll.period.end]) {
      if (v !== undefined) dateTimeWithZone(v);
    }
    if (
      poll.period.start &&
      poll.period.end &&
      Date.parse(poll.period.start) > Date.parse(poll.period.end)
    ) {
      throw new SerializationError(
        'Task.input',
        'the period ends before it starts',
      );
    }
  }
}

function pollInputs(
  poll: PollInputs | undefined,
  environment: ContractEnvironment,
): Array<Record<string, unknown>> {
  if (!poll) return [];
  const system = usable(
    NPHIES_TASK_ELEMENTS.TASK_INPUT_TYPE_SYSTEM,
    environment,
  );
  const typed = (entry: ContractEntry) =>
    codeableConcept([{ system, code: usable(entry, environment) }]);
  const out: Array<Record<string, unknown>> = [];
  for (const t of poll.includeTypes ?? []) {
    out.push({
      type: typed(NPHIES_TASK_ELEMENTS.TASK_INPUT_INCLUDE_TYPE),
      valueCode: t,
    });
  }
  for (const t of poll.excludeTypes ?? []) {
    out.push({
      type: typed(NPHIES_TASK_ELEMENTS.TASK_INPUT_EXCLUDE_TYPE),
      valueCode: t,
    });
  }
  if (poll.count !== undefined) {
    out.push({
      type: typed(NPHIES_TASK_ELEMENTS.TASK_INPUT_COUNT),
      valuePositiveInt: poll.count,
    });
  }
  if (poll.period) {
    out.push({
      type: typed(NPHIES_TASK_ELEMENTS.TASK_INPUT_PERIOD),
      valuePeriod: {
        ...(poll.period.start ? { start: poll.period.start } : {}),
        ...(poll.period.end ? { end: poll.period.end } : {}),
      },
    });
  }
  return out;
}
