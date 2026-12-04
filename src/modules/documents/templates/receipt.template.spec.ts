import { captureSquares, decodeSquares } from '../../../../test/utils/pdf-qr';
import { DocumentRendererService } from '../document-renderer.service';
import { InvoiceDocumentData, InvoiceTemplate } from './invoice.template';
import { ReceiptTemplate } from './receipt.template';

const QR = 'AQxBbCBOb29yIENsaW5pYwIPMzAwMDAwMDAwMDAwMDAz';

const data = (items = 1): InvoiceDocumentData => ({
  clinic: { name: 'عيادة النور', contactPhone: '+966500000000' },
  invoiceNumber: 'INV-2026-000001',
  issuedAt: '2026-12-04T09:30:00.000Z',
  currency: 'SAR',
  status: 'PAID',
  items: Array.from({ length: items }, (_, i) => ({
    description: `ضمادة طبية Dressing number ${i} with a long description`,
    quantity: 2,
    unitPrice: 115,
    lineTotal: 230,
  })),
  total: 230 * items,
  tax: {
    sellerLegalNameAr: 'شركة العيادة',
    sellerLegalNameEn: null,
    vatNumber: '300000000000003',
    crNumber: '1010010000',
    address: '1234 King Fahd Road, Al Olaya, Riyadh 12345',
    buyerName: null,
    buyerIdentityNumber: null,
    lines: Array.from({ length: items }, () => ({
      netAmount: 200,
      ratePercent: 15,
      taxAmount: 30,
      grossAmount: 230,
    })),
    categories: [
      { ratePercent: 15, taxableAmount: 200 * items, taxAmount: 30 * items },
    ],
    taxableAmount: 200 * items,
    taxAmount: 30 * items,
    roundingAmount: 0,
  },
  zatca: { printable: true, qrCodeData: QR, issuedAt: null },
});

describe('the 80 mm receipt', () => {
  const previous = process.env.PROCESS_ROLE;
  beforeAll(() => {
    process.env.PROCESS_ROLE = 'worker';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.PROCESS_ROLE;
    else process.env.PROCESS_ROLE = previous;
  });

  const render = (input: InvoiceDocumentData) =>
    new DocumentRendererService().render(new ReceiptTemplate(), input, 'ar');
  const boxes = (pdf: Buffer) =>
    [
      ...pdf
        .toString('latin1')
        .matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g),
    ].map((m) => [Number(m[1]), Number(m[2])]);

  it('is one 80 mm page, as long as what is on it, with a QR that scans', async () => {
    const { result, squares } = await captureSquares(() => render(data(1)));
    const [short, ...more] = boxes(result);
    expect(more).toEqual([]);
    expect(short[0]).toBe(226.77);
    expect(decodeSquares(squares.slice(squares.length / 2))).toBe(QR);

    const long = boxes(await render(data(40)));
    expect(long).toHaveLength(1);
    expect(long[0][1]).toBeGreaterThan(short[1] + 500);
  });

  const flat = (input: InvoiceDocumentData) =>
    JSON.stringify(new ReceiptTemplate().toBlocks(input, 'ar'));

  it('prints the same stored totals and identity as the A4 document, QR last', () => {
    const blocks = new ReceiptTemplate().toBlocks(data(2), 'ar');
    const a4 = new InvoiceTemplate().toBlocks(data(2), 'ar');
    const rows = (list: typeof blocks) =>
      list.filter((b) => b.type === 'bilingualRows');
    expect(rows(blocks)).toEqual(rows(a4));
    expect(blocks.at(-1)).toMatchObject({ type: 'qr', value: QR });
  });

  it('carries no QR before ZATCA gave one, and no tax line without VAT figures', () => {
    expect(
      flat({
        ...data(),
        zatca: { printable: false, qrCodeData: null, issuedAt: null },
      }),
    ).not.toContain('"qr"');
    const plain = flat({ ...data(), tax: null, zatca: null });
    expect(plain).not.toMatch(/VAT|ضريبة/);
    expect(plain).not.toContain('"table"');
    expect(plain).toContain('2 × 115.00 SAR = 230.00 SAR');
  });
});
