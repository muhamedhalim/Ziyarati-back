import JSZip from 'jszip';

import {
  docxXmlToText,
  extractKnowledgeText,
  KnowledgeExtractionError,
} from './knowledge-extraction';

async function docx(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) zip.file(name, body);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const CONTENT_TYPES = '<?xml version="1.0"?><Types/>';
const doc = (body: string) =>
  `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`;

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'RESOLVED';
  } catch (err) {
    return err instanceof KnowledgeExtractionError ? err.code : 'OTHER';
  }
}

describe('knowledge-extraction', () => {
  it('reads UTF-8 text and refuses binary / invalid UTF-8', async () => {
    await expect(
      extractKnowledgeText(Buffer.from('Hello مرحبا'), 'TXT'),
    ).resolves.toBe('Hello مرحبا');
    expect(
      await codeOf(
        extractKnowledgeText(Buffer.from([0xff, 0xfe, 0x00, 0x41]), 'TXT'),
      ),
    ).toBe('INVALID_TEXT_ENCODING');
  });

  it('extracts paragraphs, tabs and table cells from a DOCX', async () => {
    const buf = await docx({
      '[Content_Types].xml': CONTENT_TYPES,
      'word/document.xml': doc(
        '<w:p><w:r><w:t>Late policy:</w:t></w:r><w:r><w:t xml:space="preserve"> 17 minutes &amp; more</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>سياسة الإلغاء</w:t></w:r></w:p>' +
          '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cleaning</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>250 SAR</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      ),
    });
    const text = await extractKnowledgeText(buf, 'DOCX');
    expect(text).toContain('Late policy: 17 minutes & more');
    expect(text).toContain('سياسة الإلغاء');
    expect(text).toMatch(/Cleaning\s+250 SAR/);
  });

  it('refuses macro-bearing packages and non-OOXML zips', async () => {
    const macro = await docx({
      '[Content_Types].xml': CONTENT_TYPES,
      'word/document.xml': doc('<w:p><w:r><w:t>x</w:t></w:r></w:p>'),
      'word/vbaProject.bin': 'MZ',
    });
    expect(await codeOf(extractKnowledgeText(macro, 'DOCX'))).toBe(
      'MACRO_DOCUMENT_REJECTED',
    );
    const notDocx = await docx({ 'hello.txt': 'hi' });
    expect(await codeOf(extractKnowledgeText(notDocx, 'DOCX'))).toBe(
      'INVALID_DOCX',
    );
    expect(
      await codeOf(extractKnowledgeText(Buffer.from('PK not a zip'), 'DOCX')),
    ).toBe('INVALID_DOCX');
  });

  it('refuses a DOCX whose parts declare an oversized uncompressed size (zip bomb)', async () => {
    const huge =
      '<w:p><w:r><w:t>' + 'A'.repeat(26 * 1024 * 1024) + '</w:t></w:r></w:p>';
    const zip = new JSZip();
    zip.file('[Content_Types].xml', CONTENT_TYPES);
    zip.file('word/document.xml', doc(huge));
    const buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    expect(buf.length).toBeLessThan(1024 * 1024); // tiny on disk…
    expect(await codeOf(extractKnowledgeText(buf, 'DOCX'))).toBe(
      'ARCHIVE_TOO_LARGE',
    ); // …refused before inflating
  });

  it('refuses a DOCX that UNDER-declares its sizes but inflates past the cap (F-35)', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', CONTENT_TYPES);
    zip.file('word/document.xml', doc('<w:p><w:r><w:t>x</w:t></w:r></w:p>'));
    zip.file('word/media/bomb.bin', Buffer.alloc(60 * 1024 * 1024, 0x41));
    const buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    expect(buf.length).toBeLessThan(1024 * 1024);
    // Forge every central-directory "uncompressed size" down to 10 bytes.
    for (let i = 0; i + 46 < buf.length; i += 1) {
      if (buf.readUInt32LE(i) === 0x02014b50) buf.writeUInt32LE(10, i + 24);
    }
    expect(await codeOf(extractKnowledgeText(buf, 'DOCX'))).toBe(
      'ARCHIVE_TOO_LARGE',
    );
  });

  it('refuses PDFs that are not PDFs, are encrypted, or carry active content', async () => {
    expect(
      await codeOf(
        extractKnowledgeText(Buffer.from('hello world, not a pdf'), 'PDF'),
      ),
    ).toBe('INVALID_PDF');
    expect(
      await codeOf(
        extractKnowledgeText(
          Buffer.from('%PDF-1.7\n1 0 obj << /Encrypt 5 0 R >>'),
          'PDF',
        ),
      ),
    ).toBe('ENCRYPTED_PDF');
    expect(
      await codeOf(
        extractKnowledgeText(
          Buffer.from(
            '%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>',
          ),
          'PDF',
        ),
      ),
    ).toBe('ACTIVE_CONTENT_REJECTED');
    expect(
      await codeOf(
        extractKnowledgeText(
          Buffer.from('%PDF-1.7\n<< /Type /Action /S /Launch /F (cmd.exe) >>'),
          'PDF',
        ),
      ),
    ).toBe('ACTIVE_CONTENT_REJECTED');
  });

  it('decodes XML entities safely', () => {
    expect(
      docxXmlToText('<w:t>a &lt;b&gt; &#1605; &#x41; &#0; &#99999999;</w:t>'),
    ).toBe('a <b> م A  ');
  });
});
