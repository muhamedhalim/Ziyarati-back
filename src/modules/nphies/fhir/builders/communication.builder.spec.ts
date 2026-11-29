import { NPHIES_ATTACHMENT } from '../nphies-contract.v2_7';
import { buildCommunication } from './communication.builder';

/** T154: the attachment rules V2.7 §3.4.1 / §3.3.1 states. Nothing here is a limit NPHIES did not print. */
const GUID = (n: number) =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

const base = {
  environment: 'simulated' as const,
  senderLicence: 'SYNTH-PROVIDER-LICENCE',
  payerLicence: 'SYNTH-PAYER-LICENCE',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  identifier: { system: 'urn:ziyarati:simulated:comm-id', value: 'C-1' },
  about: { system: 'urn:ziyarati:simulated:claim-id', value: 'X-1' },
  ids: {
    bundleId: GUID(1),
    messageHeaderId: GUID(2),
    communicationId: GUID(3),
    providerId: GUID(4),
    insurerId: GUID(5),
  },
  timestamp: new Date('2027-03-01T08:00:00Z'),
};
const att = (over: Record<string, unknown> = {}) => ({
  contentType: 'application/pdf',
  title: 'report.pdf',
  dataBase64: Buffer.from('%PDF-1.4 synthetic').toString('base64'),
  size: 18,
  ...over,
});

describe('Communication attachments (T154; V2.7 §3.4.1, §3.3.1)', () => {
  it('the registry carries only what V2.7 prints: two document types and the title length; no size', () => {
    expect(NPHIES_ATTACHMENT.MIME_PDF).toMatchObject({
      value: 'application/pdf',
      status: 'CONFIRMED_IN_V2_7',
    });
    expect(NPHIES_ATTACHMENT.MIME_JPEG).toMatchObject({
      value: 'image/jpeg',
      status: 'CONFIRMED_IN_V2_7',
    });
    expect(NPHIES_ATTACHMENT.TITLE_MAX_LENGTH.value).toBe('250');
    expect(NPHIES_ATTACHMENT.MAX_BYTES).toMatchObject({
      value: null,
      status: 'PENDING',
    });
  });

  it('emits contentType, title, creation and inline data, and no size (size goes only with a url)', () => {
    const doc = JSON.parse(
      buildCommunication({ ...base, attachments: [att()] }).bytes.toString(
        'utf8',
      ),
    );
    const a = doc.entry[1].resource.payload[0].contentAttachment;
    expect(a).toMatchObject({
      contentType: 'application/pdf',
      title: 'report.pdf',
    });
    expect(a.creation).toBe('2027-03-01T08:00:00.000Z');
    expect(a.data).toBeTruthy();
    expect(a).not.toHaveProperty('size');
    expect(a).not.toHaveProperty('url');
  });

  it('refuses a type the IG does not list, and a title over 250 characters', () => {
    for (const contentType of ['image/png', 'text/plain', 'application/zip']) {
      expect(() =>
        buildCommunication({ ...base, attachments: [att({ contentType })] }),
      ).toThrow(/application\/pdf or image\/jpeg/);
    }
    expect(() =>
      buildCommunication({
        ...base,
        attachments: [att({ title: 'x'.repeat(251) })],
      }),
    ).toThrow(/250/);
    expect(() =>
      buildCommunication({
        ...base,
        attachments: [att({ title: 'x'.repeat(250) })],
      }),
    ).not.toThrow();
    expect(() =>
      buildCommunication({
        ...base,
        attachments: [att({ contentType: 'image/jpeg' })],
      }),
    ).not.toThrow();
  });
});
