import {
  buildSimplifiedInvoice,
  ZatcaBuildError,
  type ZatcaInvoiceSource,
} from './zatca-payload.builder';

const source = (
  over: Partial<ZatcaInvoiceSource> = {},
): ZatcaInvoiceSource => ({
  documentNumber: 'INV-2026-000001',
  currency: 'SAR',
  // 23:30 UTC is already the next day in Riyadh.
  issuedAt: new Date('2026-03-01T23:30:00.000Z'),
  totalCents: 11500,
  lines: [
    {
      description: 'Dressing',
      quantity: 1,
      grossCents: 11500,
      category: 'S',
      rateBp: 1500,
      exemptionReason: null,
    },
  ],
  supplier: {
    legalNameAr: 'شركة العيادة',
    legalNameEn: 'Clinic Co',
    crNumber: '1010010000',
    buildingNumber: '1234',
    street: 'King Fahd Road',
    additionalStreet: null,
    district: 'Al Olaya',
    city: 'Riyadh',
    postalCode: '12345',
    province: null,
    countryCode: 'SA',
  },
  buyer: {
    name: 'Patient Name',
    identityType: 'NATIONAL_ID',
    identityNumber: '1012345678',
  },
  ...over,
});

const zeroRated = {
  description: 'Checkup',
  quantity: 1,
  grossCents: 20000,
  category: 'Z' as const,
  rateBp: 0,
  exemptionReason: 'VATEX-SA-HEA',
};

const reasonOf = (input: ZatcaInvoiceSource): string => {
  try {
    buildSimplifiedInvoice(input);
  } catch (err) {
    if (err instanceof ZatcaBuildError) return err.reason;
    throw err;
  }
  return 'built';
};

describe('buildSimplifiedInvoice', () => {
  it('states a standard invoice, naming no patient', () => {
    expect(buildSimplifiedInvoice(source())).toEqual({
      language: 'ar',
      document: {
        document_number: 'INV-2026-000001',
        currency: 'SAR',
        supply_date: '2026-03-02',
        created_ts: '2026-03-01T23:30:00.000Z',
        tax_amount_type: 'I',
        supplier: {
          name: 'شركة العيادة',
          identification: { type: 'CRN', value: '1010010000' },
          address: {
            building: '1234',
            street: 'King Fahd Road',
            district: 'Al Olaya',
            city: 'Riyadh',
            postal_code: '12345',
            country: 'SA',
          },
        },
        customer: {},
        line_items: [
          {
            description: 'Dressing',
            item: 'Dressing',
            quantity: '1',
            unit_price: '115.00',
            tax: { type: 'S', percent: '15' },
          },
        ],
      },
    });
  });

  it('never asks the provider for its template or its delivery', () => {
    const payload = JSON.stringify(buildSimplifiedInvoice(source()));
    expect(payload).not.toMatch(/template|channels/);
  });

  it('names the buyer and national ID only for a zero-rated healthcare line', () => {
    const { document } = buildSimplifiedInvoice(
      source({ totalCents: 20000, lines: [zeroRated] }),
    );
    expect(document.customer).toEqual({
      name: 'Patient Name',
      identification: { type: 'NAT', value: '1012345678' },
    });
    expect(document.line_items[0].tax).toMatchObject({
      type: 'Z',
      percent: '0',
      exemption_reason: 'VATEX-SA-HEA',
    });
  });

  it('keeps a quantity only when the unit price is exact', () => {
    const base = source().lines[0];
    const build = (grossCents: number) =>
      buildSimplifiedInvoice(
        source({
          totalCents: grossCents,
          lines: [{ ...base, quantity: 3, grossCents }],
        }),
      ).document.line_items[0];
    expect(build(300)).toMatchObject({ quantity: '3', unit_price: '1.00' });
    expect(build(1000)).toMatchObject({
      quantity: '1',
      unit_price: '10.00',
      description: 'Dressing ×3',
    });
  });

  it('leaves out a line worth nothing', () => {
    const base = source().lines[0];
    const { document } = buildSimplifiedInvoice(
      source({ lines: [base, { ...base, grossCents: 0 }] }),
    );
    expect(document.line_items).toHaveLength(1);
  });

  it.each<[string, Partial<ZatcaInvoiceSource>]>([
    ['CURRENCY_NOT_SAR', { currency: 'USD' }],
    ['NO_TAX_FIGURES', { lines: [] }],
    ['LINE_TOTAL_MISMATCH', { totalCents: 11499 }],
    [
      'PROFILE_INCOMPLETE',
      { supplier: { ...source().supplier, postalCode: '123' } },
    ],
    [
      'PROFILE_INCOMPLETE',
      { supplier: { ...source().supplier, crNumber: null } },
    ],
    [
      'BUYER_IDENTITY_MISSING',
      { totalCents: 20000, lines: [zeroRated], buyer: null },
    ],
  ])('refuses with %s', (reason, over) => {
    expect(reasonOf(source(over))).toBe(reason);
  });
});
