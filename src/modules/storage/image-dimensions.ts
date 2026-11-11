/**
 * Minimal, dependency-free pixel-size reader for the three raster formats a
 * clinic logo may use. Returns null when the header cannot be parsed, which the
 * caller treats as a corrupt image. Only headers are inspected — the image is
 * never decoded.
 */
export interface ImageSize {
  width: number;
  height: number;
}

export function readImageSize(buf: Buffer, mime: string): ImageSize | null {
  try {
    switch (mime) {
      case 'image/png':
        return readPng(buf);
      case 'image/jpeg':
        return readJpeg(buf);
      case 'image/webp':
        return readWebp(buf);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function readPng(b: Buffer): ImageSize | null {
  // 8-byte signature, then IHDR chunk: length(4) "IHDR"(4) width(4) height(4)
  if (b.length < 24 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function readJpeg(b: Buffer): ImageSize | null {
  let i = 2; // after FFD8
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Standalone markers carry no length.
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

function readWebp(b: Buffer): ImageSize | null {
  if (b.length < 30) return null;
  const fourcc = b.toString('ascii', 12, 16);
  if (fourcc === 'VP8 ') {
    return {
      width: b.readUInt16LE(26) & 0x3fff,
      height: b.readUInt16LE(28) & 0x3fff,
    };
  }
  if (fourcc === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8X') {
    return {
      width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
      height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
    };
  }
  return null;
}
