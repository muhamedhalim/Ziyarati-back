import {
  CLINIC_KNOWLEDGE_TEMPLATE,
  normalizeTemplateAnswers,
  renderTemplateDocuments,
  templateCompletion,
  templateStructure,
} from './clinic-knowledge-template';

describe('clinic knowledge template', () => {
  it('covers every area the clinic owner is asked about', () => {
    const ids = CLINIC_KNOWLEDGE_TEMPLATE.flatMap((s) => s.fields.map((f) => f.id));
    expect(ids).toEqual(
      expect.arrayContaining([
        'clinic_name', 'description', 'specialties', 'branches', 'contact',
        'services', 'doctors', 'working_hours', 'holidays', 'reception_hours',
        'booking_policy', 'modification_policy', 'cancellation_policy', 'late_policy',
        'payment_methods', 'insurance', 'faqs', 'reception_instructions',
        'unavailable_services', 'escalation_rules', 'tone', 'additional_info',
      ]),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('normalises answers: trims, drops empties, drops blank list rows', () => {
    const out = normalizeTemplateAnswers({
      clinic_name: '  Zebra Clinic  ',
      description: '   ',
      faqs: [{ question: 'Parking?', answer: 'Free' }, { question: '', answer: '' }],
    });
    expect(out).toEqual({
      clinic_name: 'Zebra Clinic',
      faqs: [{ question: 'Parking?', answer: 'Free' }],
    });
  });

  it.each([
    [{ hacked: 'x' }, 'Unknown template field'],
    [{ clinic_name: 'x'.repeat(201) }, 'exceeds 200'],
    [{ clinic_name: 5 }, 'must be text'],
    [{ faqs: 'nope' }, 'must be a list'],
    [{ faqs: [{ question: 'q', evil: 'x' }] }, 'Unknown field "faqs.evil"'],
    [[], 'must be an object'],
  ])('rejects invalid answers %#', (input, message) => {
    expect(() => normalizeTemplateAnswers(input)).toThrow(message);
  });

  it('computes completion over fields (a list counts once it has an entry)', () => {
    const total = CLINIC_KNOWLEDGE_TEMPLATE.reduce((n, s) => n + s.fields.length, 0);
    const c = templateCompletion({
      clinic_name: 'Z',
      faqs: [{ question: 'q', answer: 'a' }],
    });
    expect(c.filled).toBe(2);
    expect(c.total).toBe(total);
    expect(c.percent).toBe(Math.round((2 / total) * 100));
    expect(c.sections.find((s) => s.id === 'faqs')).toEqual({ id: 'faqs', filled: 1, total: 1 });
  });

  it('renders one self-describing document per section and per list item', () => {
    const docs = renderTemplateDocuments({
      clinic_name: 'Zebra Clinic',
      cancellation_policy: 'Free up to 24h before.',
      services: [
        { name: 'Teeth cleaning', price: '250 SAR', duration: '45 min' },
        { name: 'Whitening', price: '900 SAR' },
      ],
    });
    expect(docs).toEqual([
      'Clinic knowledge — Clinic overview\nClinic name: Zebra Clinic',
      'Clinic knowledge — Services\nService: Teeth cleaning\nPrice: 250 SAR\nDuration: 45 min',
      'Clinic knowledge — Services\nService: Whitening\nPrice: 900 SAR',
      'Clinic knowledge — Booking policies\nCancellation policy: Free up to 24h before.',
    ]);
  });

  it('exposes structure (ids, types, limits) without any copy', () => {
    const structure = templateStructure();
    expect(structure[0]).toMatchObject({ id: 'basics' });
    expect(JSON.stringify(structure)).not.toContain('label');
  });
});
