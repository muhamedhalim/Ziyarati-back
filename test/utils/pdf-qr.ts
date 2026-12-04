import jsQR from 'jsqr';
import PDFDocument from 'pdfkit';

/** Pixels per module in the rebuilt picture, and the quiet zone around it. */
const SCALE = 4;
const QUIET = 4;

interface Square {
  x: number;
  y: number;
  size: number;
}

/**
 * Watches every square pdfkit is asked to draw while `render` runs. The renderer draws only QR
 * modules as rectangles, so these ARE the printed code.
 */
export async function captureSquares<T>(
  render: () => Promise<T>,
): Promise<{ result: T; squares: Square[] }> {
  const squares: Square[] = [];
  const prototype = PDFDocument.prototype as unknown as {
    rect: (
      this: unknown,
      x: number,
      y: number,
      w: number,
      h: number,
    ) => unknown;
  };
  const original = prototype.rect;
  prototype.rect = function (x, y, w, h) {
    squares.push({ x, y, size: w });
    return original.call(this, x, y, w, h);
  };
  try {
    return { result: await render(), squares };
  } finally {
    prototype.rect = original;
  }
}

/** Rebuilds the picture from the drawn squares and scans it with an independent decoder. */
export function decodeSquares(squares: Square[]): string | null {
  if (squares.length === 0) return null;
  const left = Math.min(...squares.map((s) => s.x));
  const top = Math.min(...squares.map((s) => s.y));
  const cells = squares.map((s) => ({
    col: Math.round((s.x - left) / s.size),
    row: Math.round((s.y - top) / s.size),
  }));
  const modules = Math.max(...cells.map((c) => c.col)) + 1;
  const side = (modules + 2 * QUIET) * SCALE;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const { col, row } of cells) {
    for (let dy = 0; dy < SCALE; dy++) {
      for (let dx = 0; dx < SCALE; dx++) {
        const px = (col + QUIET) * SCALE + dx;
        const py = (row + QUIET) * SCALE + dy;
        pixels.fill(0, (py * side + px) * 4, (py * side + px) * 4 + 3);
      }
    }
  }
  return jsQR(pixels, side, side)?.data ?? null;
}
