import {
  CLINIC_KNOWLEDGE_TEMPLATE,
  hasLinkedNotes,
  normalizeTemplateAnswers,
  readStoredTemplate,
  renderTemplateDocuments,
  serializeStoredTemplate,
  templateCompletion,
  templateStructure,
  upgradeTemplateAnswers,
  type ClinicCatalog,
} from './clinic-knowledge-template';

const CLEANING = '11111111-1111-4111-8111-111111111111';
const WHITENING = '33333333-3333-4333-8333-333333333333';
const DOCTOR = '22222222-2222-4222-8222-222222222222';

const catalog: ClinicCatalog = {
  services: [{ id: CLEANING, name: 'Teeth Cleaning' }],
  doctors: [{ id: DOCTOR, name: 'Sara Ali' }],
};

describe('clinic knowledge template', () => {
  const ids = CLINIC_KNOWLEDGE_TEMPLATE.flatMap((s) =>
    s.fields.map((f) => f.id),
  );

  it('asks only for information that exists in no clinic record', () => {
    expect(ids).toEqual([
      'description',
      'service_notes',
      'doctor_notes',
      'booking_policy',
      'modification_policy',
      'cancellation_policy',
      'late_policy',
      'refund_policy',
      'payment_methods',
      'insurance',
      'offers',
      'faqs',
      'reception_instructions',
      'arrival_instructions',
      'reception_hours',
      'unavailable_services',
      'escalation_rules',
      'tone',
      'additional_info',
    ]);
    const itemIds = CLINIC_KNOWLEDGE_TEMPLATE.flatMap((s) =>
      s.fields.flatMap((f) => f.itemFields?.map((i) => i.id) ?? []),
    );
    expect(itemIds).not.toEqual(
      expect.arrayContaining(['price', 'duration', 'hours', 'specialty']),
    );
  });

  it('normalises answers: trims, drops empties and blank rows, keeps note links', () => {
    const out = normalizeTemplateAnswers({
      description: '  Zebra Clinic  ',
      tone: '   ',
      faqs: [
        { question: 'Parking?', answer: 'Free' },
        { question: '', answer: '' },
      ],
      service_notes: [
        { service_id: CLEANING.toUpperCase(), notes: ' Brush. ' },
        { service_id: '', service: 'Typed only', notes: 'x' },
      ],
    });
    expect(out).toEqual({
      description: 'Zebra Clinic',
      faqs: [{ question: 'Parking?', answer: 'Free' }],
      service_notes: [
        { service_id: CLEANING, notes: 'Brush.' },
        { service: 'Typed only', notes: 'x' },
      ],
    });
  });

  it.each([
    [{ hacked: 'x' }, 'Unknown template field'],
    [{ clinic_name: 'x' }, 'Unknown template field'],
    [{ services: [] }, 'Unknown template field'],
    [{ description: 'x'.repeat(3001) }, 'exceeds 3000'],
    [{ description: 5 }, 'must be text'],
    [{ faqs: 'nope' }, 'must be a list'],
    [{ faqs: [{ question: 'q', evil: 'x' }] }, 'Unknown field "faqs.evil"'],
    [{ faqs: [{ service_id: CLEANING }] }, 'Unknown field "faqs.service_id"'],
    [
      { service_notes: [{ price: '1' }] },
      'Unknown field "service_notes.price"',
    ],
    [{ service_notes: [{ service_id: 'abc' }] }, 'must be an id'],
    [[], 'must be an object'],
  ])('rejects invalid answers %#', (input, message) => {
    expect(() => normalizeTemplateAnswers(input)).toThrow(message);
  });

  it('computes completion over fields (a list counts once it has an entry)', () => {
    const c = templateCompletion({
      description: 'Z',
      faqs: [{ question: 'q', answer: 'a' }],
    });
    expect(c.filled).toBe(2);
    expect(c.total).toBe(ids.length);
    expect(c.percent).toBe(Math.round((2 / ids.length) * 100));
    expect(c.sections.find((s) => s.id === 'faqs')).toEqual({
      id: 'faqs',
      filled: 1,
      total: 1,
    });
  });

  it('renders one self-describing document per section and per list item', () => {
    const docs = renderTemplateDocuments(
      {
        description: 'Zebra Clinic',
        cancellation_policy: 'Free up to 24h before.',
        service_notes: [
          { service_id: CLEANING, service: 'Old name', notes: 'Brush.' },
        ],
        faqs: [{ question: 'Parking?', answer: 'Free' }],
      },
      catalog,
    );
    expect(docs).toEqual([
      'Clinic knowledge — About the clinic\nAbout the clinic: Zebra Clinic',
      'Clinic knowledge — Service notes\nService: Teeth Cleaning\nPreparation, requirements and extra details: Brush.',
      'Clinic knowledge — Booking policies\nCancellation policy: Free up to 24h before.',
      'Clinic knowledge — Frequently asked questions\nFAQ: Parking?\nAnswer: Free',
    ]);
  });

  it('never renders a note that is unlinked, stale, empty or linked to the wrong kind', () => {
    expect(
      renderTemplateDocuments(
        {
          service_notes: [
            { service: 'Teeth Cleaning', notes: 'unlinked' },
            { service_id: WHITENING, notes: 'no longer offered' },
            { service_id: DOCTOR, notes: 'a doctor id' },
            { service_id: CLEANING },
          ],
          doctor_notes: [{ staff_id: CLEANING, notes: 'a service id' }],
        },
        catalog,
      ),
    ).toEqual([]);
  });

  it('knows whether the index depends on live records', () => {
    expect(hasLinkedNotes({ description: 'x' })).toBe(false);
    expect(hasLinkedNotes({ service_notes: [{ notes: 'x' }] })).toBe(false);
    expect(hasLinkedNotes({ doctor_notes: [{ staff_id: DOCTOR }] })).toBe(true);
  });

  describe('upgrading version 1', () => {
    const v1 = {
      clinic_name: 'Zebra',
      description: 'About us',
      specialties: 'Dental',
      branches: 'North',
      contact: '0500',
      working_hours: '9-5',
      holidays: 'Eid',
      reception_hours: '8-6',
      insurance: 'Bring your card.',
      services: [
        {
          name: ' teeth cleaning ',
          description: 'Gentle.',
          price: '250 SAR',
          requirements: 'Brush first.',
        },
        { name: 'Gone', requirements: 'Fast.' },
        { name: 'Teeth Cleaning', price: '1' },
      ],
      doctors: [
        { name: 'د. Sara Ali', qualifications: 'BDS', specialty: 'Dental' },
        { name: 'Nobody', hours: 'Mon' },
      ],
    };

    it('carries custom notes to live records and keeps everything else', () => {
      const { answers, legacy } = upgradeTemplateAnswers(v1, catalog);
      expect(answers).toEqual({
        description: 'About us',
        reception_hours: '8-6',
        insurance: 'Bring your card.',
        service_notes: [
          {
            service_id: CLEANING,
            service: 'teeth cleaning',
            notes: 'Gentle.\nPreparation: Brush first.',
          },
          { service: 'Gone', notes: 'Preparation: Fast.' },
        ],
        doctor_notes: [
          {
            staff_id: DOCTOR,
            doctor: 'د. Sara Ali',
            notes: 'Qualifications: BDS',
          },
        ],
      });
      expect(legacy).toEqual({
        clinic_name: 'Zebra',
        specialties: 'Dental',
        branches: 'North',
        contact: '0500',
        working_hours: '9-5',
        holidays: 'Eid',
        services: v1.services,
        doctors: v1.doctors,
      });
      // What comes out must be saveable as it stands.
      expect(normalizeTemplateAnswers(answers)).toEqual(answers);
    });

    it('links to neither when two records share a name', () => {
      const { answers } = upgradeTemplateAnswers(v1, {
        services: [
          ...catalog.services,
          { id: WHITENING, name: 'TEETH CLEANING' },
        ],
        doctors: [],
      });
      expect(answers.service_notes).toEqual([
        expect.not.objectContaining({ service_id: expect.anything() }),
        expect.anything(),
      ]);
    });

    it('reads a stored version 1 body without blanking it', () => {
      const read = readStoredTemplate(JSON.stringify(v1), catalog);
      expect(read.version).toBe(1);
      expect(read.answers.description).toBe('About us');
      expect(read.legacy.clinic_name).toBe('Zebra');
    });
  });

  describe('stored version 2', () => {
    it('round-trips', () => {
      const answers = { description: 'x' };
      const legacy = { clinic_name: 'y' };
      expect(
        readStoredTemplate(serializeStoredTemplate(answers, legacy)),
      ).toEqual({ version: 2, answers, legacy });
    });

    it('skips only what it does not understand', () => {
      const read = readStoredTemplate(
        JSON.stringify({
          v: 2,
          answers: {
            description: 'kept',
            retired_field: 'x',
            tone: 7,
            faqs: [{ question: 'q', extra: 'x' }, 'bad'],
          },
        }),
      );
      expect(read.answers).toEqual({
        description: 'kept',
        faqs: [{ question: 'q' }],
      });
      expect(read.legacy).toEqual({});
    });

    it.each([null, '', 'not json'])('reads %p as empty', (body) => {
      expect(readStoredTemplate(body).answers).toEqual({});
    });
  });

  it('exposes structure (ids, types, limits, note links) without any copy', () => {
    const structure = templateStructure();
    expect(structure[0]).toMatchObject({ id: 'about' });
    expect(structure[1].fields[0].ref).toEqual({
      kind: 'service',
      idField: 'service_id',
    });
    expect(JSON.stringify(structure)).not.toContain('label');
  });
});
