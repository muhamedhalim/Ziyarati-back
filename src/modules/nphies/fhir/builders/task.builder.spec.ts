import { ContractUnavailableError } from '../nphies-contract.v2_7';
import { SerializationError } from '../serialization';
import { assertOutboundValid } from '../validators/outbound-structural.validator';
import { TaskRequestInput, buildTaskRequest } from './task.builder';

const base = (over: Partial<TaskRequestInput> = {}): TaskRequestInput => ({
  environment: 'simulated',
  code: 'cancel',
  senderLicence: 'SYNTH-PROVIDER-LICENCE',
  payerLicence: 'SYNTH-PAYER-LICENCE',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  focusIdentifier: {
    system: 'urn:ziyarati:simulated:authorization-identifier',
    value: 'PA-0001',
  },
  ids: {
    bundleId: '11111111-1111-4111-8111-111111111111',
    messageHeaderId: '22222222-2222-4222-8222-222222222222',
    taskId: '33333333-3333-4333-8333-333333333333',
    providerId: '44444444-4444-4444-8444-444444444444',
    insurerId: '55555555-5555-4555-8555-555555555555',
  },
  timestamp: new Date('2026-03-01T08:00:00Z'),
  ...over,
});

const parts = (bytes: Buffer) => {
  const doc = JSON.parse(bytes.toString('utf8'));
  return {
    header: doc.entry[0].resource,
    task: doc.entry
      .map((e: any) => e.resource)
      .find((r: any) => r.resourceType === 'Task'),
  };
};

describe('Task builder (T106)', () => {
  it('cancel: event cancel-request, code cancel, focus.identifier is the business identifier, no nullify', () => {
    const built = buildTaskRequest(base());
    expect(() => assertOutboundValid(built.bundle)).not.toThrow();
    const { header, task } = parts(built.bytes);
    expect(header.eventCoding.code).toBe('cancel-request');
    expect(task.code.coding[0].code).toBe('cancel');
    expect(task.status).toBe('requested');
    expect(task.intent).toBe('order');
    expect(task.focus.identifier).toEqual({
      system: 'urn:ziyarati:simulated:authorization-identifier',
      value: 'PA-0001',
    });
    expect(task.input).toBeUndefined();
  });

  it('status: event status-check, code status, same focus rule', () => {
    const { header, task } = parts(
      buildTaskRequest(base({ code: 'status' })).bytes,
    );
    expect(header.eventCoding.code).toBe('status-check');
    expect(task.code.coding[0].code).toBe('status');
    expect(task.focus.identifier.value).toBe('PA-0001');
  });

  it('poll: event poll-request, code poll, no focus and no inputs when none are given', () => {
    const { header, task } = parts(
      buildTaskRequest(base({ code: 'poll', focusIdentifier: undefined }))
        .bytes,
    );
    expect(header.eventCoding.code).toBe('poll-request');
    expect(task.code.coding[0].code).toBe('poll');
    expect(task.focus).toBeUndefined();
    expect(task.input).toBeUndefined();
  });

  describe('poll inputs (T142, V2.7 §6.3.4.1 Table 26)', () => {
    const poll = (over: Record<string, unknown>, focus = false) =>
      buildTaskRequest(
        base({
          code: 'poll',
          ...(focus ? {} : { focusIdentifier: undefined }),
          poll: over,
        } as never),
      );

    it('include types, count and period are carried as Task.input', () => {
      const { task } = parts(
        poll({
          includeTypes: ['claim-response', 'communication-request'],
          count: 25,
          period: {
            start: '2027-03-01T00:00:00Z',
            end: '2027-03-02T00:00:00Z',
          },
        }).bytes,
      );
      const codes = task.input.map((i: any) => i.type.coding[0].code);
      expect(codes).toEqual([
        'include-message-type',
        'include-message-type',
        'count',
        'period',
      ]);
      expect(task.input[0].valueCode).toBe('claim-response');
      expect(task.input[2].valuePositiveInt).toBe(25);
      expect(task.input[3].valuePeriod.end).toBe('2027-03-02T00:00:00Z');
    });

    it('exclude types are carried, and a focused poll keeps its focus', () => {
      const { task } = parts(
        poll({ excludeTypes: ['payment-reconciliation'] }, true).bytes,
      );
      expect(task.input[0].type.coding[0].code).toBe('exclude-message-type');
      expect(task.focus.identifier.value).toBe('PA-0001');
    });

    it('include and exclude together are refused', () => {
      expect(() =>
        poll({ includeTypes: ['claim-response'], excludeTypes: ['x-y'] }),
      ).toThrow(/mutually exclusive/);
    });

    it.each([0, 101, 1.5, -1, Number.NaN])('count %s is refused', (count) => {
      expect(() => poll({ count })).toThrow(SerializationError);
    });

    it('count 1 and 100 are accepted', () => {
      expect(() => poll({ count: 1 })).not.toThrow();
      expect(() => poll({ count: 100 })).not.toThrow();
    });

    it('a bad period, a duplicate type and a malformed type are refused', () => {
      expect(() => poll({ period: {} })).toThrow(SerializationError);
      expect(() => poll({ period: { start: '2027-03-01' } })).toThrow(
        SerializationError,
      );
      expect(() =>
        poll({
          period: {
            start: '2027-03-02T00:00:00Z',
            end: '2027-03-01T00:00:00Z',
          },
        }),
      ).toThrow(/ends before/);
      expect(() => poll({ includeTypes: ['a-b', 'a-b'] })).toThrow(
        SerializationError,
      );
      expect(() => poll({ includeTypes: ['Claim Response'] })).toThrow(
        SerializationError,
      );
    });

    it('poll inputs on a cancel or status Task are refused, and the poll builds only in simulated', () => {
      expect(() =>
        buildTaskRequest(base({ poll: { count: 1 } } as never)),
      ).toThrow(SerializationError);
      for (const environment of ['oba', 'production'] as const) {
        expect(() =>
          buildTaskRequest(
            base({
              environment,
              code: 'poll',
              focusIdentifier: undefined,
              poll: { count: 1 },
            } as never),
          ),
        ).toThrow(ContractUnavailableError);
      }
    });
  });

  it('a cancel or status Task without its subject identifier is refused', () => {
    expect(() =>
      buildTaskRequest(base({ focusIdentifier: undefined })),
    ).toThrow(SerializationError);
    expect(() =>
      buildTaskRequest(base({ code: 'status', focusIdentifier: undefined })),
    ).toThrow(SerializationError);
  });

  it('nullify=true is built only when passed, and only on a cancel; false and absent build nothing (T127)', () => {
    const yes = parts(buildTaskRequest(base({ nullify: true })).bytes).task;
    expect(yes.input).toHaveLength(1);
    expect(yes.input[0].valueBoolean).toBe(true);
    expect(
      parts(buildTaskRequest(base({ nullify: false })).bytes).task.input,
    ).toBeUndefined();
    expect(parts(buildTaskRequest(base()).bytes).task.input).toBeUndefined();
    expect(() =>
      buildTaskRequest(base({ code: 'status', nullify: true })),
    ).toThrow(SerializationError);
  });

  it('an unknown code is refused', () => {
    expect(() => buildTaskRequest(base({ code: 'delete' as never }))).toThrow(
      SerializationError,
    );
  });

  it('the Task code literals are PENDING MISS-02: refused outside simulated', () => {
    for (const environment of ['production', 'oba'] as const) {
      expect(() => buildTaskRequest(base({ environment }))).toThrow(
        ContractUnavailableError,
      );
    }
  });

  it('the same input rebuilds the same bytes', () => {
    expect(
      buildTaskRequest(base()).bytes.equals(buildTaskRequest(base()).bytes),
    ).toBe(true);
  });
});
