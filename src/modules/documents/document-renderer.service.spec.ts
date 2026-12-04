import { captureSquares, decodeSquares } from '../../../test/utils/pdf-qr';
import { DocumentRendererService } from './document-renderer.service';
import { DocumentTemplate, DocumentBlock } from './document-blocks';

const withWorkerRole = <T>(fn: () => T): T => {
  const prev = process.env.PROCESS_ROLE;
  process.env.PROCESS_ROLE = 'worker';
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.PROCESS_ROLE;
    else process.env.PROCESS_ROLE = prev;
  }
};

const template = (blocks: DocumentBlock[]): DocumentTemplate => ({
  toBlocks: () => blocks,
});

describe('DocumentRendererService', () => {
  const prevRole = process.env.PROCESS_ROLE;
  afterEach(() => {
    if (prevRole === undefined) delete process.env.PROCESS_ROLE;
    else process.env.PROCESS_ROLE = prevRole;
  });

  it('refuses to construct outside the worker role', () => {
    delete process.env.PROCESS_ROLE;
    expect(() => new DocumentRendererService()).toThrow(/worker process/);

    process.env.PROCESS_ROLE = 'api';
    expect(() => new DocumentRendererService()).toThrow(/worker process/);
  });

  it('constructs successfully when PROCESS_ROLE=worker', () => {
    withWorkerRole(() => {
      expect(() => new DocumentRendererService()).not.toThrow();
    });
  });

  it('renders a valid PDF for English content', async () => {
    const buffer = await withWorkerRole(() => {
      const svc = new DocumentRendererService();
      return svc.render(
        template([
          { type: 'heading', text: 'Invoice' },
          { type: 'text', text: 'Thank you for your visit.' },
          { type: 'keyValue', rows: [{ label: 'Total', value: '350.00 SAR' }] },
          {
            type: 'table',
            headers: ['Service', 'Price'],
            rows: [['Consult', '100.00']],
          },
        ]),
        {},
        'en',
      );
    });
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
    expect(buffer.length).toBeGreaterThan(100);
  });

  it('renders a valid PDF for Arabic content (bidi layout)', async () => {
    const buffer = await withWorkerRole(() => {
      const svc = new DocumentRendererService();
      return svc.render(
        template([
          { type: 'heading', text: 'فاتورة ضريبية' },
          {
            type: 'text',
            text: 'رقم الفاتورة INV-2026-00142 والمبلغ 350.00 SAR',
          },
        ]),
        {},
        'ar',
      );
    });
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });

  it('paginates across a page boundary rather than overflowing silently', async () => {
    const manyLines: DocumentBlock[] = Array.from({ length: 80 }, (_, i) => ({
      type: 'text' as const,
      text: `Line ${i}`,
    }));
    const buffer = await withWorkerRole(() => {
      const svc = new DocumentRendererService();
      return svc.render(template(manyLines), {}, 'en');
    });
    // A real multi-page PDF has more than one `/Type /Page` object.
    const pageCount = (
      buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []
    ).length;
    expect(pageCount).toBeGreaterThan(1);
  });

  it('calls the template with the requested data and locale', async () => {
    const toBlocks = jest.fn().mockReturnValue([{ type: 'text', text: 'x' }]);
    await withWorkerRole(() => {
      const svc = new DocumentRendererService();
      return svc.render({ toBlocks }, { invoiceId: 'i1' }, 'ar');
    });
    expect(toBlocks).toHaveBeenCalledWith({ invoiceId: 'i1' }, 'ar');
  });
});

describe('tax document blocks (spec 021, phase 6)', () => {
  const render = (blocks: DocumentBlock[], locale: 'ar' | 'en' = 'ar') =>
    withWorkerRole(() =>
      new DocumentRendererService().render(template(blocks), {}, locale),
    );
  const pages = (pdf: Buffer) =>
    pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0;

  it.each([60, 420, 700])(
    'draws a QR that scans back to exactly the %i bytes given',
    async (bytes) => {
      const value = Buffer.from(
        Array.from({ length: bytes }, (_, i) => i % 251),
      ).toString('base64');
      const { squares } = await captureSquares(() =>
        render([{ type: 'qr', value, caption: { ar: 'رمز', en: 'QR' } }]),
      );
      expect(decodeSquares(squares)).toBe(value);
    },
  );

  it.each(['ar', 'en'] as const)(
    'carries long tables onto further pages (%s)',
    async (locale) => {
      const pdf = await render(
        [
          {
            type: 'bilingualTable',
            columns: [
              { en: 'Description', ar: 'الوصف', width: 0.7 },
              { en: 'Total', ar: 'الإجمالي', width: 0.3 },
            ],
            rows: Array.from({ length: 60 }, (_, i) => [
              `خدمة طويلة الاسم جدا with a very long English description number ${i} repeated for wrapping`,
              '10.00 SAR',
            ]),
          },
          {
            type: 'bilingualRows',
            rows: [{ en: 'Total', ar: 'الإجمالي', value: 'x'.repeat(300) }],
          },
        ],
        locale,
      );
      expect(pages(pdf)).toBeGreaterThan(1);
      expect(pages(pdf)).toBeLessThan(8);
    },
  );
});
