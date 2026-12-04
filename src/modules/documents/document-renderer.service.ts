import { Injectable } from '@nestjs/common';
import * as path from 'node:path';
import PDFDocument from 'pdfkit';
import qrcode from 'qrcode-generator';

import { DocumentBlock, DocumentTemplate } from './document-blocks';
import { ARABIC_BLOCK, layoutBidiText } from './bidi-text-layout';

interface Layout {
  margin: number;
  width: number;
  /** Too narrow for side-by-side labels: rows stack, and every line wraps. */
  narrow: boolean;
}
const A4: Layout = { margin: 50, width: 495, narrow: false }; // 595pt less margins
/** 80 mm is 226.77pt. */
const RECEIPT_WIDTH = 226.77;
const RECEIPT: Layout = { margin: 8, width: RECEIPT_WIDTH - 16, narrow: true };
/** The tallest page a PDF may have; a receipt is cut to its content within it. */
const MAX_PAGE_HEIGHT = 14_400;
const LINE_HEIGHT = 22;

const SMALL_LINE = 15;
const SMALL_SIZE = 9;
/** Printed edge of the QR including its quiet zone; ZATCA codes are dense, so not smaller. */
const QR_SIZE = 135;
const QR_QUIET_MODULES = 4;
/** The side columns of a bilingual row: English left, Arabic right, the value between. */
const LABEL_WIDTH = 140;

type Align = 'left' | 'center' | 'right';
/** Where to draw something `needed` points tall, starting a page if it does not fit. */
type Place = (y: number, needed: number) => number;

/** The dark modules of a QR code for `value`, error correction M. */
export function qrModules(value: string): boolean[][] {
  const qr = qrcode(0, 'M');
  qr.addData(value, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, col) => qr.isDark(row, col)),
  );
}

const FONT_DIR = path.join(__dirname, 'fonts');
const ARABIC_FONT_PATH = path.join(FONT_DIR, 'NotoNaskhArabic-Arabic-400.woff');
const LATIN_FONT_PATH = path.join(FONT_DIR, 'NotoNaskhArabic-Latin-400.woff');

/**
 * Spec 014 (Clinic Platform Completion) — T021 (S4/S12/S13). The ONE PDF
 * rendering seam, shared by the invoice document (T091+) and report export
 * (T178+). Per contracts/internal-seams.md §7 and research.md O-1 (the T001
 * spike's findings, which this implementation follows exactly).
 *
 * WORKER ROLE ONLY: throws if constructed anywhere `PROCESS_ROLE` is not
 * `'worker'` (set by `worker.ts`, never by `main.ts`/`migrate.ts`) — PDF
 * generation is unbounded CPU work and must never run on a request path
 * (R2, FR-I013).
 *
 * Templates receive pre-sanitised, already-authorized data (`data:
 * unknown`) — this service performs no data access, no authorization
 * check, and no domain interpretation of its own. It only lays out the
 * `DocumentBlock[]` a template produces.
 */
@Injectable()
export class DocumentRendererService {
  constructor() {
    if (process.env.PROCESS_ROLE !== 'worker') {
      throw new Error(
        'DocumentRendererService may only be constructed in the worker process ' +
          '(PROCESS_ROLE=worker) — PDF rendering must never run on an API request path. ' +
          'See research.md R2.',
      );
    }
  }

  async render(
    template: DocumentTemplate,
    data: unknown,
    locale: 'ar' | 'en',
  ): Promise<Buffer> {
    const blocks = template.toBlocks(data, locale);
    const rtl = locale === 'ar';
    if (template.page !== 'receipt') {
      return (await this.draw(blocks, rtl, A4)).pdf;
    }
    // Drawn once on the tallest page to learn its length, then on a page of that length.
    const { end } = await this.draw(blocks, rtl, RECEIPT, MAX_PAGE_HEIGHT);
    const height = Math.min(
      MAX_PAGE_HEIGHT,
      Math.ceil(end + RECEIPT.margin + SMALL_LINE),
    );
    return (await this.draw(blocks, rtl, RECEIPT, height)).pdf;
  }

  private async draw(
    blocks: DocumentBlock[],
    rtl: boolean,
    layout: Layout,
    rollHeight?: number,
  ): Promise<{ pdf: Buffer; end: number }> {
    const { margin } = layout;
    const doc = new PDFDocument({
      size: rollHeight ? [RECEIPT_WIDTH, rollHeight] : 'A4',
      margin,
    });
    doc.registerFont('arabic', ARABIC_FONT_PATH);
    doc.registerFont('latin', LATIN_FONT_PATH);
    doc.font(rtl ? 'arabic' : 'latin').fontSize(11);

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    // Returns where to draw something `needed` points tall: here, or at the top of a new page.
    const place: Place = (cursor, needed) => {
      if (cursor + needed <= doc.page.height - margin) return cursor;
      doc.addPage();
      return margin;
    };

    let y = margin;
    for (const block of blocks) {
      y = layout.narrow
        ? this.renderNarrowBlock(doc, block, y, rtl, place, layout)
        : this.renderBlock(doc, block, y, rtl, place, layout);
    }

    doc.end();
    return { pdf: await done, end: y };
  }

  /** The blocks whose A4 form assumes a wide page; the rest are drawn as on A4. */
  private renderNarrowBlock(
    doc: PDFKit.PDFDocument,
    block: DocumentBlock,
    y: number,
    rtl: boolean,
    place: Place,
    layout: Layout,
  ): number {
    const { margin: x, width } = layout;
    const line = (
      cursor: number,
      text: string,
      align: Align = rtl ? 'right' : 'left',
    ) => this.drawRow(doc, cursor, place, [{ text, x, width, align }]);
    doc.fontSize(SMALL_SIZE);
    let cursor = y;
    switch (block.type) {
      case 'heading':
        doc.fontSize(11);
        cursor = line(cursor, block.text, 'center') + 4;
        break;
      case 'text':
        cursor = line(cursor, block.text);
        break;
      case 'keyValue':
        for (const row of block.rows) {
          cursor = line(cursor, `${row.label}: ${row.value}`);
        }
        break;
      case 'bilingualRows':
        for (const row of block.rows) {
          cursor = this.drawRow(doc, cursor, place, [
            { text: row.en, x, width: width / 2 - 2, align: 'left' },
            {
              text: row.ar,
              x: x + width / 2 + 2,
              width: width / 2 - 2,
              align: 'right',
            },
          ]);
          cursor = line(cursor, row.value, 'center') + 2;
        }
        break;
      default:
        return this.renderBlock(doc, block, y, rtl, place, layout);
    }
    doc.fontSize(11);
    return cursor;
  }

  private renderBlock(
    doc: PDFKit.PDFDocument,
    block: DocumentBlock,
    y: number,
    rtl: boolean,
    place: Place,
    layout: Layout,
  ): number {
    const { margin: PAGE_MARGIN, width: CONTENT_WIDTH } = layout;
    switch (block.type) {
      case 'spacer':
        return y + LINE_HEIGHT / 2;

      case 'heading': {
        const top = place(y, LINE_HEIGHT * 1.5);
        doc.fontSize(15);
        this.drawLine(doc, block.text, top, rtl);
        doc.fontSize(11);
        return top + LINE_HEIGHT * 1.5;
      }

      case 'text': {
        const top = place(y, LINE_HEIGHT);
        this.drawLine(doc, block.text, top, rtl);
        return top + LINE_HEIGHT;
      }

      case 'keyValue': {
        let cursor = y;
        for (const row of block.rows) {
          cursor = place(cursor, LINE_HEIGHT);
          this.drawLine(doc, `${row.label}: ${row.value}`, cursor, rtl);
          cursor += LINE_HEIGHT;
        }
        return cursor;
      }

      case 'table': {
        let cursor = y;
        const columns = block.headers.length || 1;
        const colWidth = CONTENT_WIDTH / columns;
        const rows = [block.headers, ...block.rows];
        for (const row of rows) {
          cursor = place(cursor, LINE_HEIGHT);
          // A table row's columns are drawn right-to-left for `ar` (mirrors
          // the physical page layout a reader expects), left-to-right for
          // `en` — the CONTENT of each individual cell still goes through
          // the same bidi text layout either way, since a cell can itself
          // mix scripts (e.g. an Arabic service name, a Latin price).
          const cells = rtl ? [...row].reverse() : row;
          cells.forEach((cell, i) => {
            const cellX = PAGE_MARGIN + i * colWidth;
            this.drawCell(doc, cell, cellX, cursor, colWidth, rtl);
          });
          cursor += LINE_HEIGHT;
        }
        return cursor;
      }

      case 'bilingualTitle': {
        const top = place(y, LINE_HEIGHT * 2.5);
        doc.fontSize(14);
        this.drawMixed(
          doc,
          block.ar,
          PAGE_MARGIN,
          top,
          CONTENT_WIDTH,
          'center',
        );
        doc.fontSize(11);
        this.drawMixed(
          doc,
          block.en,
          PAGE_MARGIN,
          top + LINE_HEIGHT,
          CONTENT_WIDTH,
          'center',
        );
        return top + LINE_HEIGHT * 2.3;
      }

      case 'bilingualRows': {
        let cursor = y;
        const valueWidth = CONTENT_WIDTH - 2 * LABEL_WIDTH;
        doc.fontSize(SMALL_SIZE);
        for (const row of block.rows) {
          cursor = this.drawRow(doc, cursor, place, [
            { text: row.en, x: PAGE_MARGIN, width: LABEL_WIDTH, align: 'left' },
            {
              text: row.value,
              x: PAGE_MARGIN + LABEL_WIDTH,
              width: valueWidth,
              align: 'center',
            },
            {
              text: row.ar,
              x: PAGE_MARGIN + CONTENT_WIDTH - LABEL_WIDTH,
              width: LABEL_WIDTH,
              align: 'right',
            },
          ]);
        }
        doc.fontSize(11);
        return cursor;
      }

      case 'bilingualTable': {
        doc.fontSize(SMALL_SIZE - 1);
        const columns = rtl ? [...block.columns].reverse() : block.columns;
        let x = PAGE_MARGIN;
        const slots = columns.map((column) => {
          const slot = { column, x, width: column.width * CONTENT_WIDTH };
          x += slot.width;
          return slot;
        });
        const cells = (texts: string[]) =>
          slots.map((slot, i) => ({
            text: texts[i],
            x: slot.x + 2,
            width: slot.width - 4,
            align: (rtl ? 'right' : 'left') as Align,
          }));
        const rule = (at: number) => {
          doc
            .moveTo(PAGE_MARGIN, at - 2)
            .lineTo(PAGE_MARGIN + CONTENT_WIDTH, at - 2)
            .lineWidth(0.5)
            .stroke();
        };
        let cursor = this.drawRow(
          doc,
          y,
          place,
          cells(columns.map((c) => c.ar)),
        );
        cursor = this.drawRow(
          doc,
          cursor,
          place,
          cells(columns.map((c) => c.en)),
        );
        rule(cursor);
        for (const row of block.rows) {
          cursor = this.drawRow(
            doc,
            cursor + 2,
            place,
            cells(rtl ? [...row].reverse() : row),
          );
        }
        rule(cursor + 2);
        doc.fontSize(11);
        return cursor + 2;
      }

      case 'qr': {
        const top = place(y, QR_SIZE + 2 * SMALL_LINE);
        const modules = qrModules(block.value);
        const cell = QR_SIZE / (modules.length + 2 * QR_QUIET_MODULES);
        const left = PAGE_MARGIN + (CONTENT_WIDTH - QR_SIZE) / 2;
        modules.forEach((row, r) => {
          row.forEach((dark, col) => {
            if (!dark) return;
            doc.rect(
              left + (col + QR_QUIET_MODULES) * cell,
              top + (r + QR_QUIET_MODULES) * cell,
              cell,
              cell,
            );
          });
        });
        doc.fillColor('black').fill();
        doc.fontSize(SMALL_SIZE);
        this.drawMixed(
          doc,
          block.caption.ar,
          PAGE_MARGIN,
          top + QR_SIZE,
          CONTENT_WIDTH,
          'center',
        );
        this.drawMixed(
          doc,
          block.caption.en,
          PAGE_MARGIN,
          top + QR_SIZE + SMALL_LINE,
          CONTENT_WIDTH,
          'center',
        );
        doc.fontSize(11);
        return top + QR_SIZE + 2 * SMALL_LINE;
      }

      default:
        return y;
    }
  }

  /** Cells side by side, each wrapped within its width; the row is as tall as the tallest. */
  private drawRow(
    doc: PDFKit.PDFDocument,
    y: number,
    place: Place,
    cells: { text: string; x: number; width: number; align: Align }[],
  ): number {
    const wrapped = cells.map((cell) => ({
      ...cell,
      lines: this.wrap(doc, cell.text, cell.width),
    }));
    const height = Math.max(...wrapped.map((c) => c.lines.length)) * SMALL_LINE;
    const top = place(y, height);
    for (const cell of wrapped) {
      cell.lines.forEach((line, i) =>
        this.drawMixed(
          doc,
          line,
          cell.x,
          top + i * SMALL_LINE,
          cell.width,
          cell.align,
        ),
      );
    }
    return top + height;
  }

  /** Breaks on spaces, and inside a word only when the word alone is too wide. */
  private wrap(doc: PDFKit.PDFDocument, text: string, width: number): string[] {
    const lines: string[] = [];
    let line = '';
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (this.widthOf(doc, candidate) <= width) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const char of word) {
        if (line && this.widthOf(doc, line + char) > width) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }

  private widthOf(doc: PDFKit.PDFDocument, text: string): number {
    return layoutBidiText(text).reduce(
      (sum, seg) => sum + doc.font(seg.font).widthOfString(seg.text),
      0,
    );
  }

  /** One line of text in either or both scripts, placed within `width`. */
  private drawMixed(
    doc: PDFKit.PDFDocument,
    text: string,
    x: number,
    y: number,
    width: number,
    align: Align,
  ): void {
    if (!text) return;
    const free = Math.max(0, width - this.widthOf(doc, text));
    let cursor =
      x + (align === 'left' ? 0 : align === 'right' ? free : free / 2);
    for (const seg of layoutBidiText(text)) {
      doc.font(seg.font).text(seg.text, cursor, y, {
        lineBreak: false,
        ...(seg.font === 'arabic' ? { features: ['rtla' as const] } : {}),
      });
      cursor += doc.font(seg.font).widthOfString(seg.text);
    }
  }

  /** A full-width A4 line, right-aligned RTL (bidi-laid-out) or left-aligned LTR. */
  private drawLine(
    doc: PDFKit.PDFDocument,
    text: string,
    y: number,
    rtl: boolean,
  ): void {
    const { margin: PAGE_MARGIN, width: CONTENT_WIDTH } = A4;
    if (!rtl) {
      if (ARABIC_BLOCK.test(text)) {
        return this.drawMixed(doc, text, PAGE_MARGIN, y, CONTENT_WIDTH, 'left');
      }
      doc
        .font('latin')
        .text(text, PAGE_MARGIN, y, { width: CONTENT_WIDTH, align: 'left' });
      return;
    }
    const segments = layoutBidiText(text);
    let totalWidth = 0;
    for (const seg of segments)
      totalWidth += doc.font(seg.font).widthOfString(seg.text);
    let x = PAGE_MARGIN + CONTENT_WIDTH - totalWidth;
    for (const seg of segments) {
      doc
        .font(seg.font)
        .text(seg.text, x, y, { lineBreak: false, features: ['rtla'] });
      x += doc.font(seg.font).widthOfString(seg.text);
    }
  }

  /** A single table cell within a fixed column width. */
  private drawCell(
    doc: PDFKit.PDFDocument,
    text: string,
    x: number,
    y: number,
    width: number,
    rtl: boolean,
  ): void {
    if (!rtl) {
      if (ARABIC_BLOCK.test(text)) {
        return this.drawMixed(doc, text, x, y, width, 'left');
      }
      doc.font('latin').text(text, x, y, { width, align: 'left' });
      return;
    }
    const segments = layoutBidiText(text);
    let totalWidth = 0;
    for (const seg of segments)
      totalWidth += doc.font(seg.font).widthOfString(seg.text);
    let cursorX = x + Math.max(0, width - totalWidth);
    for (const seg of segments) {
      doc
        .font(seg.font)
        .text(seg.text, cursorX, y, { lineBreak: false, features: ['rtla'] });
      cursorX += doc.font(seg.font).widthOfString(seg.text);
    }
  }
}
