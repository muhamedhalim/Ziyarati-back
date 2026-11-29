import { SIMULATED_TASK_ERROR_CODES } from '../simulated-response-codes';
import { parseTaskResponse } from './task-response.parser';
import { taskResponseBundle } from '../../test-support/authorization-fixtures';

const REQ = '99999999-9999-4999-8999-999999999999';
const known = { knownErrorCodes: SIMULATED_TASK_ERROR_CODES };

describe('Task response parser (T107, quickstart Q48)', () => {
  it('a completed cancel is COMPLETED, read from Task.status only', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, { status: 'completed' }),
      known,
    );
    expect(p).toMatchObject({
      found: true,
      status: 'completed',
      outcome: 'COMPLETED',
      errorCodes: [],
    });
  });

  it.each([
    'requested',
    'received',
    'accepted',
    'ready',
    'in-progress',
    'on-hold',
  ])(
    'status %s is IN_PROGRESS (a status check that is still being worked on)',
    (status) => {
      expect(
        parseTaskResponse(taskResponseBundle(REQ, { status }), known).outcome,
      ).toBe('IN_PROGRESS');
    },
  );

  it.each(['failed', 'rejected'])('status %s is FAILED', (status) => {
    expect(
      parseTaskResponse(taskResponseBundle(REQ, { status }), known).outcome,
    ).toBe('FAILED');
  });

  it('an error output with a KNOWN adjudication-error code is FAILED and the code is reported', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, {
        status: 'failed',
        errorCodes: ['SYNTH-ADJ-ERROR-1'],
      }),
      known,
    );
    expect(p.outcome).toBe('FAILED');
    expect(p.errorCodes).toEqual(['SYNTH-ADJ-ERROR-1']);
    expect(p.unknownCodes).toEqual([]);
  });

  it('an UNKNOWN error code is UNRECOGNISED so the subject goes to OUTCOME_UNKNOWN', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, {
        status: 'failed',
        errorCodes: ['NOT-IN-THE-LIST'],
      }),
      known,
    );
    expect(p.outcome).toBe('UNRECOGNISED');
    expect(p.unknownCodes).toContain('error:NOT-IN-THE-LIST');
  });

  it('with the adjudication-error ValueSet not imported (MISS-02) every error code is unknown', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, {
        status: 'failed',
        errorCodes: ['SYNTH-ADJ-ERROR-1'],
      }),
    );
    expect(p.outcome).toBe('UNRECOGNISED');
  });

  it('an error output beats a completed status: the cancel is not read as done', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, {
        status: 'completed',
        errorCodes: ['SYNTH-ADJ-ERROR-1'],
      }),
      known,
    );
    expect(p.outcome).toBe('FAILED');
  });

  it('an unknown Task.status is UNRECOGNISED, never guessed', () => {
    const p = parseTaskResponse(
      taskResponseBundle(REQ, { status: 'teleported' }),
      known,
    );
    expect(p.outcome).toBe('UNRECOGNISED');
    expect(p.unknownCodes).toContain('status:teleported');
  });

  it('cancelled and entered-in-error describe the Task itself: UNRECOGNISED', () => {
    for (const status of ['cancelled', 'entered-in-error']) {
      expect(
        parseTaskResponse(taskResponseBundle(REQ, { status }), known).outcome,
      ).toBe('UNRECOGNISED');
    }
  });

  it('no Task, garbage and non-objects never throw and are UNRECOGNISED', () => {
    for (const body of [
      '',
      'not json',
      '[]',
      '{"resourceType":"Bundle"}',
      Buffer.from('{}'),
      JSON.stringify({ entry: [null, 3] }),
    ]) {
      const p = parseTaskResponse(body as never);
      expect(p.found).toBe(false);
      expect(p.outcome).toBe('UNRECOGNISED');
    }
  });

  it('an output of another type is not an error', () => {
    const doc = {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Task',
            status: 'completed',
            output: [
              {
                type: { coding: [{ code: 'note' }] },
                valueCodeableConcept: { coding: [{ code: 'WHATEVER' }] },
              },
            ],
          },
        },
      ],
    };
    const p = parseTaskResponse(doc, known);
    expect(p.outcome).toBe('COMPLETED');
    expect(p.errorCodes).toEqual([]);
  });
});
