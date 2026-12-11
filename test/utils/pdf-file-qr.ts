/**
 * Reads back the QR code the document renderer DRAWS into a PDF (spec 021): the renderer paints
 * each dark module as a filled square (`x y w h re`), so the squares are collected from the
 * (Flate-compressed) content streams, laid out on a grid, rasterised and decoded with jsQR.
 *
 * This checks what a phone would scan, independently of the value the renderer was given.
 * Test-only; assumes one QR per page and that no other equal-sized squares are drawn.
 */
import { inflateSync } from 'node:zlib';
import jsQR from 'jsqr';

function contentStreams(pdf: Buffer): string[] {
  const text = pdf.toString('latin1');
  const out: string[] = [];
  const re = /stream\r?\n/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    const raw = pdf.subarray(start, end);
    try {
      out.push(inflateSync(raw).toString('latin1'));
    } catch {
      out.push(raw.toString('latin1'));
    }
    re.lastIndex = end;
  }
  return out;
}

/** Every QR found in the PDF, decoded; one per content stream that holds one. */
export function readPdfQrCodes(pdf: Buffer): string[] {
  const decoded: string[] = [];
  for (const stream of contentStreams(pdf)) {
    const squares = [
      ...stream.matchAll(
        /(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) re/g,
      ),
    ]
      .map((m) => m.slice(1, 5).map(Number))
      .filter(([, , w, h]) => w > 0 && Math.abs(w - h) < 1e-3);
    if (squares.length < 50) continue;
    // The module size is the most common square size.
    const sizes = new Map<string, number>();
    for (const [, , w] of squares) {
      const k = w.toFixed(3);
      sizes.set(k, (sizes.get(k) ?? 0) + 1);
    }
    const cell = Number([...sizes].sort((a, b) => b[1] - a[1])[0][0]);
    const modules = squares.filter(([, , w]) => Math.abs(w - cell) < 1e-3);
    const minX = Math.min(...modules.map(([x]) => x));
    const minY = Math.min(...modules.map(([, y]) => y));
    const dark = modules.map(([x, y]) => [
      Math.round((y - minY) / cell),
      Math.round((x - minX) / cell),
    ]);
    const size = Math.max(...dark.flat()) + 1;
    const scale = 6;
    const quiet = 4;
    const px = (size + 2 * quiet) * scale;
    const rgba = new Uint8ClampedArray(px * px * 4).fill(255);
    for (const [row, col] of dark) {
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const y = (row + quiet) * scale + dy;
          const x = (col + quiet) * scale + dx;
          const i = (y * px + x) * 4;
          rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
        }
      }
    }
    const code = jsQR(rgba, px, px);
    if (code) decoded.push(code.data);
  }
  return decoded;
}
