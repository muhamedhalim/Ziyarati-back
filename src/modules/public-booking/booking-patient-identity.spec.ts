import {
  bookedPatientIdentity,
  describePatientIdentity,
  extractPatientIdentity,
  IDENTITY_AMBIGUOUS_PLACEHOLDER,
  IDENTITY_PLACEHOLDER,
  identifiedCustomerId,
  PATIENT_IDENTITY_TTL_MS,
  readPatientIdentity,
  sealPatientIdentity,
} from './booking-patient-identity';

const P = IDENTITY_PLACEHOLDER;

describe('extractPatientIdentity', () => {
  it.each([
    ['1098765432', P, 'NATIONAL_ID', '1098765432'],
    ['my id is 2098765432.', `my id is ${P}.`, 'IQAMA', '2098765432'],
    ['ID:1098765432', `ID:${P}`, 'NATIONAL_ID', '1098765432'],
    ['رقم الهوية ١٠٩٨٧٦٥٤٣٢ شكرا', `رقم الهوية ${P} شكرا`, 'NATIONAL_ID', '1098765432'],
    ['1098-765-432', P, 'NATIONAL_ID', '1098765432'],
    ['1 098 765 432', P, 'NATIONAL_ID', '1098765432'],
    ['Sara Ali 1098765432 0512345678', `Sara Ali ${P} 0512345678`, 'NATIONAL_ID', '1098765432'],
    ['1098765432, again 1098765432', `${P}, again ${P}`, 'NATIONAL_ID', '1098765432'],
    ['1098765432\n2', `${P}\n2`, 'NATIONAL_ID', '1098765432'],
  ])('takes the number out of %j', (text, masked, type, number) => {
    expect(extractPatientIdentity(text)).toEqual({
      text: masked,
      identity: { type, number },
    });
  });

  it.each([
    '0512345678',
    '+966512345678',
    '+1 2025550123',
    '00966 1098765432',
    '109876543',
    '10987654321',
    '3098765432',
    '2026-12-17 10:30',
    '17-12-2026',
    'booking ref A1098765432',
    '1098765432.50',
    'tomorrow at 10',
    '',
  ])('leaves %j alone', (text) => {
    expect(extractPatientIdentity(text)).toEqual({ text });
  });

  it('two different numbers: both are hidden and neither is taken', () => {
    const res = extractPatientIdentity('1098765432 or 2098765432');
    expect(res.identity).toBeUndefined();
    expect(res.text).not.toMatch(/\d{4}/);
    expect(res.text).toContain(IDENTITY_AMBIGUOUS_PLACEHOLDER);
  });
});

describe('the number on the session', () => {
  const identity = { type: 'NATIONAL_ID' as const, number: '1098765432' };
  const now = new Date('2026-12-17T10:00:00Z');

  it('reads back until it expires', () => {
    const session = { patientIdentity: sealPatientIdentity(identity, now) };
    expect(readPatientIdentity(session, now.getTime() + 1000)).toEqual(identity);
    expect(
      readPatientIdentity(session, now.getTime() + PATIENT_IDENTITY_TTL_MS),
    ).toBeUndefined();
  });

  it('an unreadable or absent value means "ask", never an error', () => {
    expect(readPatientIdentity({})).toBeUndefined();
    expect(
      readPatientIdentity({
        patientIdentity: { type: 'NATIONAL_ID', number: 'garbage', at: new Date().toISOString() },
      }),
    ).toBeUndefined();
  });

  it('after booking keeps no number, only which record — for the same person, clinic and day', () => {
    const stored = bookedPatientIdentity(
      'NATIONAL_ID',
      { tenantId: 't1', customerId: 'c1', fullName: 'Sara  Ali' },
      now,
    );
    expect(JSON.stringify(stored)).not.toContain(identity.number);
    const session = { patientIdentity: stored };
    const t = now.getTime() + 1000;
    expect(readPatientIdentity(session, t)).toBeUndefined();
    expect(identifiedCustomerId(session, 't1', 'sara ali', t)).toBe('c1');
    expect(identifiedCustomerId(session, 't1', 'Omar Ali', t)).toBeUndefined();
    expect(identifiedCustomerId(session, 't2', 'Sara Ali', t)).toBeUndefined();
  });

  it('is described by its last four digits only', () => {
    expect(describePatientIdentity(identity)).toBe('National ID ending 5432');
  });
});
