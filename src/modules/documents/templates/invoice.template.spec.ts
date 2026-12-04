import { CreditNoteTemplate } from './credit-note.template';
import { InvoiceTemplate, InvoiceDocumentData } from './invoice.template';

const DATA: InvoiceDocumentData = {
  clinic: {
    name: 'Ziyarati Clinic',
    legalName: 'Ziyarati Medical Co.',
    registrationNumber: 'CR-12345',
    contactEmail: 'clinic@example.test',
    contactPhone: '+966500000000',
  },
  patient: {
    name: 'محمد العتيبي',
    phone: '+966511111111',
    email: 'patient@example.test',
  },
  invoiceNumber: 'INV-2026-000001',
  issuedAt: '2026-01-15T00:00:00.000Z',
  currency: 'SAR',
  status: 'OPEN',
  items: [
    {
      description: 'Consultation',
      quantity: 1,
      unitPrice: 150,
      lineTotal: 150,
    },
    { description: 'X-Ray', quantity: 2, unitPrice: 32.86, lineTotal: 65.72 },
  ],
  total: 215.72,
};

describe('InvoiceTemplate (T094 — FR-I002, FR-I006, FR-I011)', () => {
  const template = new InvoiceTemplate();

  it.each(['en', 'ar'] as const)(
    'produces every FR-I002 field with no invented tax/discount line (%s)',
    (locale) => {
      const blocks = template.toBlocks(DATA, locale);

      const heading = blocks.find((b) => b.type === 'heading');
      expect(heading).toMatchObject({
        type: 'heading',
        text: 'Ziyarati Clinic',
      });

      const allText = JSON.stringify(blocks);
      expect(allText).toContain('CR-12345');
      expect(allText).toContain('INV-2026-000001');
      expect(allText).toContain('2026-01-15T00:00:00.000Z');
      expect(allText).toContain('SAR');
      expect(allText).toContain('OPEN');
      expect(allText).toContain('Consultation');
      expect(allText).toContain('215.72');

      // FR-I006 — no tax/discount line may ever appear.
      expect(allText.toLowerCase()).not.toContain('tax');
      expect(allText.toLowerCase()).not.toContain('discount');

      const table = blocks.find((b) => b.type === 'table');
      expect(table).toBeDefined();
      if (table?.type === 'table') {
        expect(table.headers).toHaveLength(4);
        expect(table.rows).toHaveLength(2);
      }
    },
  );

  it.each(['en', 'ar'] as const)(
    'prints the stored VAT figures and seller identity of a VAT invoice (%s)',
    (locale) => {
      const blocks = template.toBlocks(
        {
          ...DATA,
          total: 10,
          items: [
            {
              description: 'Dressing',
              quantity: 1,
              unitPrice: 10,
              lineTotal: 10,
            },
          ],
          tax: {
            sellerLegalNameAr: 'شركة زيارتي الطبية',
            sellerLegalNameEn: null,
            vatNumber: '300000000000003',
            crNumber: '1010010000',
            address: '1234, King Fahd Road, Al Olaya, Riyadh, 12345',
            buyerName: 'محمد العتيبي',
            buyerIdentityNumber: null,
            lines: [
              {
                netAmount: 8.7,
                ratePercent: 15,
                taxAmount: 1.3,
                grossAmount: 10,
              },
            ],
            categories: [
              { ratePercent: 15, taxableAmount: 8.7, taxAmount: 1.31 },
            ],
            taxableAmount: 8.7,
            taxAmount: 1.31,
            roundingAmount: -0.01,
          },
        } satisfies InvoiceDocumentData,
        locale,
      );
      const text = JSON.stringify(blocks);
      for (const expected of [
        '300000000000003',
        'شركة زيارتي الطبية',
        '1010010000',
        '8.70 SAR',
        '1.31 SAR',
        '-0.01 SAR',
        '10.00 SAR',
      ]) {
        expect(text).toContain(expected);
      }
      const table = blocks.find((b) => b.type === 'bilingualTable');
      expect(table?.type === 'bilingualTable' && table.columns).toHaveLength(7);
    },
  );

  it('renders no patient block when the invoice has no linked customer', () => {
    const blocks = template.toBlocks({ ...DATA, patient: null }, 'en');
    const invoiceKeyValue = blocks.find(
      (b, i) => b.type === 'keyValue' && i > 0,
    );
    expect(JSON.stringify(invoiceKeyValue)).not.toContain('Patient');
  });
});

describe('VAT invoice and credit note (spec 021, phase 6)', () => {
  const zeroRated: InvoiceDocumentData = {
    ...DATA,
    issuedAt: '2026-03-01T23:30:00.000Z',
    total: 200,
    items: [
      { description: 'Checkup', quantity: 1, unitPrice: 200, lineTotal: 200 },
    ],
    zatca: { printable: true, qrCodeData: 'QR-FROM-ZATCA', issuedAt: null },
    tax: {
      sellerLegalNameAr: 'شركة زيارتي الطبية',
      sellerLegalNameEn: 'Ziyarati Medical Co.',
      vatNumber: '300000000000003',
      crNumber: '1010010000',
      address: '1234, King Fahd Road, Al Olaya, Riyadh, 12345',
      buyerName: 'محمد العتيبي',
      buyerIdentityNumber: '1012345678',
      lines: [
        {
          netAmount: 200,
          ratePercent: 0,
          taxAmount: 0,
          grossAmount: 200,
          exemptionReason: 'VATEX-SA-HEA',
        },
      ],
      categories: [{ ratePercent: 0, taxableAmount: 200, taxAmount: 0 }],
      taxableAmount: 200,
      taxAmount: 0,
      roundingAmount: 0,
    },
  };
  const template = new InvoiceTemplate();

  it('is the same bilingual document in either locale, with every simplified-invoice field', () => {
    const blocks = template.toBlocks(zeroRated, 'ar');
    expect(template.toBlocks(zeroRated, 'en')).toEqual(blocks);
    const text = JSON.stringify(blocks);
    for (const expected of [
      'فاتورة ضريبية مبسطة',
      'Simplified tax invoice',
      'شركة زيارتي الطبية',
      'Ziyarati Medical Co.',
      '300000000000003',
      '1010010000',
      'King Fahd Road',
      'INV-2026-000001',
      // Riyadh time, not UTC.
      '2026-03-02 02:30:00',
      'محمد العتيبي',
      '1012345678',
      'VATEX-SA-HEA',
      'Private healthcare to citizen',
      'Total excl. VAT',
      'Total VAT',
      'Total incl. VAT',
      '200.00 SAR',
    ]) {
      expect(text).toContain(expected);
    }
    expect(blocks[1]).toMatchObject({ type: 'qr', value: 'QR-FROM-ZATCA' });
  });

  it('prints the issue time ZATCA holds when it differs', () => {
    const blocks = template.toBlocks(
      {
        ...zeroRated,
        zatca: { ...zeroRated.zatca!, issuedAt: '2026-03-02T09:00:00.000Z' },
      },
      'ar',
    );
    expect(JSON.stringify(blocks)).toContain('2026-03-02 12:00:00');
  });

  it.each([
    ['nothing is owed to ZATCA', null],
    [
      'the code is not printable',
      { printable: false, qrCodeData: 'X', issuedAt: null },
    ],
  ])('draws no QR when %s', (_case, zatca) => {
    const blocks = template.toBlocks({ ...zeroRated, zatca }, 'ar');
    expect(blocks.some((b) => b.type === 'qr')).toBe(false);
  });

  it('names the invoice a credit note credits, and no payment state', () => {
    const blocks = new CreditNoteTemplate().toBlocks({
      ...zeroRated,
      invoiceNumber: 'CN-2026-000001',
      originalInvoiceNumber: 'INV-2026-000001',
      reason: 'Refund | استرداد',
      visit: { paid: 200, balanceDue: 0 },
    });
    const text = JSON.stringify(blocks);
    expect(blocks[0]).toMatchObject({
      type: 'bilingualTitle',
      en: 'Credit note for a simplified tax invoice',
    });
    for (const expected of [
      'CN-2026-000001',
      'Original invoice',
      'INV-2026-000001',
      'Refund | استرداد',
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('Balance due');
  });
});
