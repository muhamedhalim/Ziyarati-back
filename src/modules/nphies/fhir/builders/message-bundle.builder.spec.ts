import { randomUUID } from 'node:crypto';

import { NPHIES_EVENTS } from '../nphies-contract.v2_7';
import { SerializationError } from '../serialization';
import {
  MessageBundleInput,
  SIMULATED_EVENT_SYSTEM,
  buildMessageBundle,
} from './message-bundle.builder';

function input(over: Partial<MessageBundleInput> = {}): MessageBundleInput {
  return {
    environment: 'simulated',
    event: NPHIES_EVENTS.ELIGIBILITY_REQUEST,
    senderLicence: 'SYNTH-PROVIDER-001',
    destinationLicence: 'SYNTH-PAYER-001',
    sourceEndpoint: 'https://synthetic.example.test/provider',
    destinationEndpoint: 'https://synthetic.example.test/payer',
    focus: { resourceType: 'CoverageEligibilityRequest' },
    resources: [{ resourceType: 'Patient' }],
    timestamp: new Date('2026-11-28T10:00:00.900Z'),
    ...over,
  };
}

describe('message Bundle builder (V2.7 §6.2.11-§6.2.12)', () => {
  it('builds type=message with the MessageHeader first and fullUrl on every entry', () => {
    const m = buildMessageBundle(input());
    const b = m.bundle as any;
    expect(b.resourceType).toBe('Bundle');
    expect(b.type).toBe('message');
    expect(b.entry[0].resource.resourceType).toBe('MessageHeader');
    for (const e of b.entry) expect(e.fullUrl).toMatch(/^urn:uuid:/);
    expect(b.entry[1].resource.resourceType).toBe('CoverageEligibilityRequest');
  });

  it('uses GUID ids and a timestamp to the second with a time zone', () => {
    const m = buildMessageBundle(input());
    const b = m.bundle as any;
    expect(b.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.entry[0].resource.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.timestamp).toBe('2026-11-28T10:00:00Z');
  });

  it('rejects a non-GUID id', () => {
    expect(() => buildMessageBundle(input({ bundleId: 'not-a-guid' }))).toThrow(
      SerializationError,
    );
    expect(() => buildMessageBundle(input({ messageHeaderId: '123' }))).toThrow(
      SerializationError,
    );
  });

  it('sets eventCoding, destination, sender, source and focus', () => {
    const h = (buildMessageBundle(input()).bundle as any).entry[0].resource;
    expect(h.eventCoding.code).toBe('eligibility-request');
    expect(h.eventCoding.system).toBe(SIMULATED_EVENT_SYSTEM);
    expect(h.destination[0].receiver.identifier.value).toBe('SYNTH-PAYER-001');
    expect(h.sender.identifier.system).toBe(
      'http://nphies.sa/license/provider-license',
    );
    expect(h.sender.identifier.value).toBe('SYNTH-PROVIDER-001');
    expect(h.source.endpoint).toBe('https://synthetic.example.test/provider');
    expect(h.focus[0].reference).toMatch(/^urn:uuid:/);
  });

  it('a resend reuses the stored ids and yields identical bytes', () => {
    const first = buildMessageBundle(input());
    const again = buildMessageBundle(
      input({
        bundleId: first.bundleId,
        messageHeaderId: first.messageHeaderId,
        focus: {
          resourceType: 'CoverageEligibilityRequest',
          id: first.focusId,
        },
        resources: [
          {
            resourceType: 'Patient',
            id: (first.bundle as any).entry[2].resource.id,
          },
        ],
      }),
    );
    expect(again.bytes.equals(first.bytes)).toBe(true);
  });

  it('two builds without stored ids never share an id', () => {
    expect(buildMessageBundle(input()).bundleId).not.toBe(
      buildMessageBundle(input()).bundleId,
    );
  });

  it('does not emit meta.profile (version suffix UNRESOLVED, T072)', () => {
    const b = buildMessageBundle(input()).bundle as any;
    expect(JSON.stringify(b)).not.toContain('"profile"');
  });

  it('refuses an UNRESOLVED event outside simulated', () => {
    expect(() =>
      buildMessageBundle(
        input({
          environment: 'production',
          event: NPHIES_EVENTS.PRIORAUTH_REQUEST,
        }),
      ),
    ).toThrow(/UNRESOLVED/);
  });

  it('refuses the unresolved event code system in production', () => {
    expect(() =>
      buildMessageBundle(input({ environment: 'production' })),
    ).toThrow(/UNRESOLVED/);
  });

  it('refuses an OBA message: the sender identity is not confirmed (T063)', () => {
    expect(() => buildMessageBundle(input({ environment: 'oba' }))).toThrow(
      /OBA sender identity/,
    );
  });

  it('builds a response header with the answered MessageHeader.id and code', () => {
    const asked = randomUUID();
    const r = buildMessageBundle(
      input({
        event: NPHIES_EVENTS.ELIGIBILITY_RESPONSE,
        respondsTo: { identifier: asked, code: 'ok' },
      }),
    );
    const h = (r.bundle as any).entry[0].resource;
    expect(h.response).toEqual({ identifier: asked, code: 'ok' });
  });

  it('refuses a missing licence identifier value', () => {
    expect(() => buildMessageBundle(input({ senderLicence: '' }))).toThrow(
      SerializationError,
    );
  });
});
