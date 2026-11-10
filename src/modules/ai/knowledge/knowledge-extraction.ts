/**
 * Text extraction for uploaded knowledge files. Pure functions over a Buffer —
 * no Nest, no I/O — so the same code runs inside the isolated worker thread
 * (`knowledge-extraction.worker.ts`) and, where no compiled worker exists
 * (ts-node / unit tests), in-process.
 *
 * Every format is treated as hostile input:
 *  - TXT / MD: must be valid UTF-8 (a replacement character means it is not).
 *  - DOCX: must be a real OOXML package (`[Content_Types].xml` +
 *    `word/document.xml`); macro-bearing packages (`vbaProject.bin`) are
 *    refused; entry count and the declared uncompressed size of the parts we
 *    read are capped BEFORE inflating (zip-bomb guard).
 *  - PDF: encrypted and active-content PDFs (JavaScript, launch actions,
 *    embedded files, XFA/RichMedia) are refused; pdf.js runs with `eval`
 *    disabled and font loading off — we only read text items.
 */

import {
  assertZipInflationBounded,
  ZipInflationError,
} from '../../../common/import/zip-inflation-bound';

export type ExtractableType = 'TXT' | 'MD' | 'PDF' | 'DOCX';

export class KnowledgeExtractionError extends Error {
  constructor(
    readonly code:
      | 'INVALID_TEXT_ENCODING'
      | 'INVALID_DOCX'
      | 'MACRO_DOCUMENT_REJECTED'
      | 'ARCHIVE_TOO_LARGE'
      | 'INVALID_PDF'
      | 'ENCRYPTED_PDF'
      | 'ACTIVE_CONTENT_REJECTED'
      | 'NO_TEXT_FOUND'
      | 'UNSUPPORTED_EXTRACTOR',
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeExtractionError';
  }
}

const MAX_ZIP_ENTRIES = 2_000;
const MAX_DOCX_XML_BYTES = 25 * 1024 * 1024;
/** Real inflated size of the WHOLE package (media included), checked before JSZip builds anything. */
const MAX_DOCX_PACKAGE_BYTES = 50 * 1024 * 1024;
const MAX_PDF_PAGES = 500;

/** Name tokens that make a PDF active rather than a document. */
const PDF_ACTIVE_CONTENT =
  /\/(?:JavaScript|JS|Launch|EmbeddedFiles?|RichMedia|XFA|SubmitForm|ImportData)\b/;

export async function extractKnowledgeText(
  buffer: Buffer,
  type: ExtractableType,
): Promise<string> {
  switch (type) {
    case 'TXT':
    case 'MD':
      return extractUtf8(buffer);
    case 'DOCX':
      return extractDocx(buffer);
    case 'PDF':
      return extractPdf(buffer);
    default:
      throw new KnowledgeExtractionError(
        'UNSUPPORTED_EXTRACTOR',
        `No text extractor for ${String(type)}`,
      );
  }
}

function extractUtf8(buffer: Buffer): string {
  const text = buffer.toString('utf8');
  if (text.includes('�') || text.includes('\u0000')) {
    throw new KnowledgeExtractionError(
      'INVALID_TEXT_ENCODING',
      'The file is not valid UTF-8 text.',
    );
  }
  return text;
}

async function extractDocx(buffer: Buffer): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const JSZip = require('jszip') as typeof import('jszip');
  // Zip-bomb guard (audit F-35): the declared sizes below are attacker-controlled, so the
  // REAL inflated size is bounded first, with a hard output cap per entry.
  try {
    assertZipInflationBounded(buffer, {
      maxUncompressedBytes: MAX_DOCX_PACKAGE_BYTES,
      maxEntries: MAX_ZIP_ENTRIES,
    });
  } catch (err) {
    if (err instanceof ZipInflationError) {
      if (err.reason === 'too_large' || err.reason === 'too_many_entries') {
        throw new KnowledgeExtractionError(
          'ARCHIVE_TOO_LARGE',
          'The document is too large to read.',
        );
      }
      throw new KnowledgeExtractionError(
        'INVALID_DOCX',
        'The file is not a valid Word document.',
      );
    }
    throw err;
  }
  let zip: import('jszip');
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
  } catch {
    throw new KnowledgeExtractionError(
      'INVALID_DOCX',
      'The file is not a valid Word document.',
    );
  }
  const names = Object.keys(zip.files);
  if (names.length > MAX_ZIP_ENTRIES) {
    throw new KnowledgeExtractionError(
      'ARCHIVE_TOO_LARGE',
      'The document has too many parts.',
    );
  }
  if (names.some((n) => /vbaProject\.bin$/i.test(n) || /activeX/i.test(n))) {
    throw new KnowledgeExtractionError(
      'MACRO_DOCUMENT_REJECTED',
      'Documents containing macros or ActiveX controls are not accepted.',
    );
  }
  const main = zip.file('word/document.xml');
  if (!zip.file('[Content_Types].xml') || !main) {
    throw new KnowledgeExtractionError(
      'INVALID_DOCX',
      'The file is not a valid Word document.',
    );
  }
  const parts = [
    main,
    ...names
      .filter((n) =>
        /^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(n),
      )
      .map((n) => zip.file(n)!)
      .filter(Boolean),
  ];
  let declared = 0;
  for (const part of parts) {
    // Declared uncompressed size, read from the central directory BEFORE
    // inflating anything — a bomb is refused without being expanded.
    const size = (part as unknown as { _data?: { uncompressedSize?: number } })
      ._data?.uncompressedSize;
    declared += typeof size === 'number' ? size : 0;
  }
  if (declared > MAX_DOCX_XML_BYTES) {
    throw new KnowledgeExtractionError(
      'ARCHIVE_TOO_LARGE',
      'The document is too large to read.',
    );
  }
  const texts: string[] = [];
  let produced = 0;
  for (const part of parts) {
    const xml = await part.async('string');
    produced += xml.length;
    if (produced > MAX_DOCX_XML_BYTES) {
      throw new KnowledgeExtractionError(
        'ARCHIVE_TOO_LARGE',
        'The document is too large to read.',
      );
    }
    texts.push(docxXmlToText(xml));
  }
  return texts.join('\n\n');
}

/** WordprocessingML → plain text: paragraphs, tabs, breaks and table cells. */
export function docxXmlToText(xml: string): string {
  return xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:delText[^>]*>[\s\S]*?<\/w:delText>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => safeCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) =>
      safeCodePoint(parseInt(h, 16)),
    )
    .replace(/&amp;/g, '&');
}

function safeCodePoint(cp: number): string {
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff
    ? String.fromCodePoint(cp)
    : '';
}

async function extractPdf(buffer: Buffer): Promise<string> {
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new KnowledgeExtractionError(
      'INVALID_PDF',
      'The file is not a valid PDF.',
    );
  }
  // Raw scan for active-content name tokens (uncompressed dictionaries).
  const raw = buffer.toString('latin1');
  if (/\/Encrypt\b/.test(raw)) {
    throw new KnowledgeExtractionError(
      'ENCRYPTED_PDF',
      'Password-protected or encrypted PDFs cannot be read.',
    );
  }
  if (PDF_ACTIVE_CONTENT.test(raw)) {
    throw new KnowledgeExtractionError(
      'ACTIVE_CONTENT_REJECTED',
      'PDFs containing scripts, attachments or interactive forms are not accepted.',
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getDocumentProxy } = require('unpdf') as typeof import('unpdf');
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer), {
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
    } as Record<string, unknown>);
  } catch (err) {
    const name = (err as { name?: string }).name ?? '';
    if (/Password/i.test(name)) {
      throw new KnowledgeExtractionError(
        'ENCRYPTED_PDF',
        'Password-protected PDFs cannot be read.',
      );
    }
    throw new KnowledgeExtractionError(
      'INVALID_PDF',
      'The PDF could not be read.',
    );
  }
  try {
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new KnowledgeExtractionError(
        'ARCHIVE_TOO_LARGE',
        `PDFs are limited to ${MAX_PDF_PAGES} pages.`,
      );
    }
    const pages: string[] = [];
    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let line = '';
      const lines: string[] = [];
      for (const item of content.items as Array<{
        str?: string;
        hasEOL?: boolean;
      }>) {
        if (typeof item.str !== 'string') continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = '';
        }
      }
      if (line) lines.push(line);
      pages.push(lines.join('\n'));
      page.cleanup();
    }
    const text = pages.join('\n\n');
    if (!text.trim()) {
      throw new KnowledgeExtractionError(
        'NO_TEXT_FOUND',
        'No selectable text was found (scanned PDFs are not supported).',
      );
    }
    return text;
  } finally {
    const disposable = pdf as unknown as {
      loadingTask?: { destroy?: () => Promise<void> };
    };
    await disposable.loadingTask?.destroy?.().catch(() => undefined);
  }
}
