import { createHash } from 'node:crypto';
import { AppError, ErrorCode } from '../../common/errors';

/**
 * `fieldNestingDepth` (multer@2.2.0+, ZT-004b — see research.md D3) is
 * enforced at runtime but not yet reflected in `@nestjs/platform-express`'s
 * bundled `MulterOptions['limits']` type as of 11.1.29 — only the `.d.ts`
 * lags, and that interface is not part of the package's exported public API
 * (only reachable via a non-exported deep path), so it cannot be imported
 * and extended directly. This local type mirrors busboy's own documented
 * limits shape (https://github.com/mscdex/busboy#exports) plus the missing
 * field, and is the single place that gap is bridged — reused by every
 * multipart upload route's `FileInterceptor` `limits` object rather than
 * repeating a type assertion at each of the three call sites.
 */
export interface MulterLimitsWithNestingDepth {
  fieldNameSize?: number;
  fieldSize?: number;
  fields?: number;
  fileSize?: number;
  files?: number;
  parts?: number;
  headerPairs?: number;
  fieldNestingDepth: number;
}

/**
 * Allow-list and limits for tenant document uploads.
 *
 * Verification documents are legal artefacts (CR, national ID, MoH license, …)
 * supplied as PDFs or scans. We deliberately accept ONLY these four content
 * types — anything executable or unexpected is rejected before it ever reaches
 * the bucket. The MIME is authoritative for the stored extension; the original
 * filename's extension is validated separately to defeat double-extension
 * tricks (e.g. `passport.pdf.exe`).
 */

export interface AllowedUploadType {
  /** Canonical MIME the client must send. */
  mime: string;
  /** Extensions that legitimately map to this MIME (lower-case, no dot). */
  extensions: string[];
}

export const ALLOWED_UPLOAD_TYPES: readonly AllowedUploadType[] = [
  { mime: 'application/pdf', extensions: ['pdf'] },
  { mime: 'image/png', extensions: ['png'] },
  { mime: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
  { mime: 'image/webp', extensions: ['webp'] },
] as const;

export const ALLOWED_MIME_TYPES: readonly string[] = ALLOWED_UPLOAD_TYPES.map(
  (t) => t.mime,
);

export const ALLOWED_EXTENSIONS: readonly string[] =
  ALLOWED_UPLOAD_TYPES.flatMap((t) => t.extensions);

/** Default hard cap on a single upload (10 MB). Override with `UPLOAD_MAX_BYTES`. */
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Lower-case slug safe for an object path segment: the segment `buildKey` derives from a docType. */
export function docTypeSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60) || 'document'
  );
}

/**
 * Resolved upload size cap. Read from `UPLOAD_MAX_BYTES` at module load so it can
 * be referenced both in the multer interceptor limit (decorator-time) and in the
 * controller's explicit boundary check.
 */
export function resolveMaxUploadBytes(): number {
  const raw = Number(process.env.UPLOAD_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_UPLOAD_BYTES;
}

export const MAX_UPLOAD_BYTES = resolveMaxUploadBytes();

/** Default signed-URL lifetime for private reads (5 min). Override with `SIGNED_URL_EXPIRES_SECONDS`. */
export const DEFAULT_SIGNED_URL_TTL_SECONDS = 5 * 60;

export function isAllowedMime(mime: string): boolean {
  return ALLOWED_MIME_TYPES.includes(mime);
}

// ─── Upload policies ────────────────────────────────────────────────────────

/**
 * An upload policy: what a given KIND of object is allowed to be.
 *
 * The bucket serves two very different populations of file, and collapsing them
 * into one allow-list would mean loosening the strict one:
 *
 *  - DOCUMENT — tenant verification artefacts (CR, national ID, MoH licence).
 *    Uploaded by users, legally significant, so: four formats only, every one
 *    magic-byte verified, extension must agree with the MIME.
 *
 *  - WHATSAPP_MEDIA — files a patient sent to the clinic over WhatsApp.
 *    Fetched by us from Meta's API over TLS with the tenant's bearer token, so
 *    the file never transits an anonymous uploader and the declared MIME comes
 *    from Meta, not from a client. The realistic threat is "a patient sent
 *    something weird", not "an attacker is spoofing a content type at us".
 *    The allow-list therefore covers the media WhatsApp actually carries, and
 *    magic bytes are verified for every format we have a signature for
 *    (`requireMagicBytes: false` means "verify when known", not "never check").
 *    There is no filename/extension rule because WhatsApp media routinely
 *    arrives with no filename at all.
 */
export interface UploadPolicy {
  /** Human-readable name, used in error messages. */
  readonly name: string;
  readonly allowedTypes: readonly AllowedUploadType[];
  /** When true, an unverifiable format is rejected outright. */
  readonly requireMagicBytes: boolean;
  /** When true, the original filename's extension must match the MIME. */
  readonly requireExtensionMatch: boolean;
}

export const DOCUMENT_UPLOAD_POLICY: UploadPolicy = {
  name: 'document',
  allowedTypes: ALLOWED_UPLOAD_TYPES,
  requireMagicBytes: true,
  requireExtensionMatch: true,
};

export const AI_TRAINING_UPLOAD_POLICY: UploadPolicy = {
  name: 'AI knowledge file',
  allowedTypes: [
    { mime: 'text/plain', extensions: ['txt'] },
    { mime: 'text/markdown', extensions: ['md', 'markdown'] },
    { mime: 'application/pdf', extensions: ['pdf'] },
    {
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      extensions: ['docx'],
    },
  ],
  // Plain text has no reliable magic bytes; strict MIME + extension + UTF-8
  // extraction validation is performed before indexing. PDF ("%PDF") and DOCX
  // (ZIP container) ARE signature-checked here (`hasSignature`), and deeply
  // validated again by the isolated extractor (knowledge-extraction.ts).
  requireMagicBytes: false,
  requireExtensionMatch: true,
};

/** Media types WhatsApp can deliver inbound. Executables/archives are absent by design. */
export const WHATSAPP_MEDIA_UPLOAD_TYPES: readonly AllowedUploadType[] = [
  { mime: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
  { mime: 'image/png', extensions: ['png'] },
  { mime: 'image/webp', extensions: ['webp'] },
  { mime: 'image/gif', extensions: ['gif'] },
  { mime: 'application/pdf', extensions: ['pdf'] },
  { mime: 'audio/aac', extensions: ['aac'] },
  { mime: 'audio/mp4', extensions: ['m4a'] },
  { mime: 'audio/mpeg', extensions: ['mp3'] },
  { mime: 'audio/amr', extensions: ['amr'] },
  { mime: 'audio/ogg', extensions: ['ogg'] },
  { mime: 'video/mp4', extensions: ['mp4'] },
  { mime: 'video/3gpp', extensions: ['3gp'] },
  { mime: 'text/plain', extensions: ['txt'] },
  { mime: 'application/msword', extensions: ['doc'] },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extensions: ['docx'],
  },
  { mime: 'application/vnd.ms-excel', extensions: ['xls'] },
  {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extensions: ['xlsx'],
  },
] as const;

export const WHATSAPP_MEDIA_UPLOAD_POLICY: UploadPolicy = {
  name: 'WhatsApp media',
  allowedTypes: WHATSAPP_MEDIA_UPLOAD_TYPES,
  requireMagicBytes: false,
  requireExtensionMatch: false,
};

/**
 * Spec 014 (Clinic Platform Completion) — T182/T183 (US13). Files a
 * report-export job writes itself (`XlsxWriterService`'s own output, and —
 * per FR-X003 — a future PDF-format export via the SAME renderer T095 uses
 * for invoices). The bucket never receives these bytes from a client
 * upload: they are generated server-side from the export's own registry
 * entry, so `requireMagicBytes`/`requireExtensionMatch` stay `true` anyway
 * (defence in depth — a bug that fed the wrong buffer in is still caught),
 * matching `DOCUMENT_UPLOAD_POLICY`'s strictness rather than loosening it.
 */
export const REPORT_EXPORT_UPLOAD_POLICY: UploadPolicy = {
  name: 'report export',
  allowedTypes: [
    {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extensions: ['xlsx'],
    },
    { mime: 'application/pdf', extensions: ['pdf'] },
  ],
  requireMagicBytes: true,
  requireExtensionMatch: true,
};

/**
 * The signed XML of a reported e-invoice (spec 021), downloaded from the provider by the worker —
 * never from a client upload.
 */
export const ZATCA_XML_UPLOAD_POLICY: UploadPolicy = {
  name: 'signed e-invoice',
  allowedTypes: [{ mime: 'application/xml', extensions: ['xml'] }],
  requireMagicBytes: false,
  requireExtensionMatch: true,
};

export function policyAllowsMime(policy: UploadPolicy, mime: string): boolean {
  return policy.allowedTypes.some((t) => t.mime === mime);
}

/** Preferred storage extension for a MIME under a policy. */
export function policyExtensionForMime(
  policy: UploadPolicy,
  mime: string,
): string | null {
  return (
    policy.allowedTypes.find((t) => t.mime === mime)?.extensions[0] ?? null
  );
}

/**
 * Enforces a policy's content rules on a buffer.
 *
 * Magic bytes are checked whenever a signature is KNOWN, under every policy —
 * a relaxed policy only decides what happens for formats we cannot verify
 * (reject vs. accept), never whether to skip a check we could have made.
 */
export function assertPolicyContent(
  buffer: Buffer,
  mime: string,
  policy: UploadPolicy,
): void {
  if (hasSignature(mime)) {
    assertMagicBytes(buffer, mime);
    return;
  }
  if (policy.requireMagicBytes) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: `File type "${mime}" cannot be content-verified and is not accepted.`,
    });
  }
}

/** True when `matchesSignature` knows this MIME's magic number. */
export function hasSignature(mime: string): boolean {
  return SIGNED_MIMES.has(mime);
}

const SIGNED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

export function normalizeExtension(ext: string): string {
  return ext.toLowerCase().replace(/^\.+/, '');
}

export function isAllowedExtension(ext: string): boolean {
  return ALLOWED_EXTENSIONS.includes(normalizeExtension(ext));
}

/** Preferred storage extension for a MIME (first in its extension list). */
export function extensionForMime(mime: string): string | null {
  const type = ALLOWED_UPLOAD_TYPES.find((t) => t.mime === mime);
  return type ? type.extensions[0] : null;
}

/** True when the original filename's extension is consistent with its MIME. */
export function extensionMatchesMime(filename: string, mime: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return false;
  const ext = normalizeExtension(filename.slice(dot + 1));
  const type = ALLOWED_UPLOAD_TYPES.find((t) => t.mime === mime);
  return !!type && type.extensions.includes(ext);
}

export function extensionMatchesMimeForPolicy(
  filename: string,
  mime: string,
  policy: UploadPolicy,
): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return false;
  const ext = normalizeExtension(filename.slice(dot + 1));
  const type = policy.allowedTypes.find((t) => t.mime === mime);
  return !!type && type.extensions.includes(ext);
}

/** SHA-256 hex digest of a buffer. */
export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Validates that a buffer's leading bytes match the magic number for its
 * declared MIME. This catches content-type spoofing (e.g. an `.exe` renamed to
 * `.pdf`) and truncated/corrupted uploads that no longer parse as the format.
 */
export function assertMagicBytes(buffer: Buffer, mime: string): void {
  const ok = matchesSignature(buffer, mime);
  if (!ok) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message:
        'File content does not match its declared type, or the file is corrupted.',
    });
  }
}

function matchesSignature(buf: Buffer, mime: string): boolean {
  if (buf.length < 12) return false;
  switch (mime) {
    case 'application/pdf':
      // "%PDF"
      return (
        buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46
      );
    case 'image/png':
      // \x89 P N G \r \n \x1a \n
      return (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case 'image/jpeg':
      // FF D8 FF
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/webp':
      // "RIFF" .... "WEBP"
      return (
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x45 &&
        buf[10] === 0x42 &&
        buf[11] === 0x50
      );
    case 'image/gif':
      // "GIF87a" / "GIF89a"
      return (
        buf[0] === 0x47 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x38 &&
        (buf[4] === 0x37 || buf[4] === 0x39) &&
        buf[5] === 0x61
      );
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      // .xlsx / .docx is a ZIP (OOXML) container — "PK\x03\x04" local-file-header
      // signature. Same check any ZIP-based Office format would use; there is
      // no format-specific magic number deeper than "this is a ZIP".
      return (
        buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
      );
    default:
      return false;
  }
}

// ─── Clinic logo ────────────────────────────────────────────────────────────

/** docType (and therefore object-key segment `clinic_logo`) for a clinic's public logo. */
export const CLINIC_LOGO_DOC_TYPE = 'clinic-logo';

/**
 * A clinic logo is shown to anonymous visitors, so it is restricted to raster
 * formats we can fully verify (PNG/JPEG/WEBP — never SVG, which can carry
 * script, and never PDF). Every format is magic-byte verified.
 */
export const CLINIC_LOGO_UPLOAD_POLICY: UploadPolicy = {
  name: 'clinic logo',
  allowedTypes: [
    { mime: 'image/png', extensions: ['png'] },
    { mime: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
    { mime: 'image/webp', extensions: ['webp'] },
  ],
  requireMagicBytes: true,
  requireExtensionMatch: true,
};

/** Logo size cap (2 MB) — far tighter than the generic 10 MB document cap. */
export const CLINIC_LOGO_MAX_BYTES = 2 * 1024 * 1024;
/** Smallest / largest accepted pixel edge. */
export const CLINIC_LOGO_MIN_DIMENSION = 64;
export const CLINIC_LOGO_MAX_DIMENSION = 4096;

// ─── Clinic marketplace cover ───────────────────────────────────────────────

/**
 * docType (object-key segment `clinic_cover`) for the wide cover image of a clinic's ZiyaraBooking
 * page (spec 022, T036). Shown to anonymous visitors, so it takes the logo's raster-only,
 * magic-byte-verified policy.
 */
export const CLINIC_COVER_DOC_TYPE = 'clinic-cover';
export const CLINIC_COVER_UPLOAD_POLICY: UploadPolicy = {
  ...CLINIC_LOGO_UPLOAD_POLICY,
  name: 'clinic cover',
};
/** Cover size cap (3 MB) — a wide photo, still far under the generic document cap. */
export const CLINIC_COVER_MAX_BYTES = 3 * 1024 * 1024;
/** Smallest accepted width / height and largest accepted edge, in pixels. */
export const CLINIC_COVER_MIN_WIDTH = 960;
export const CLINIC_COVER_MIN_HEIGHT = 320;
export const CLINIC_COVER_MAX_DIMENSION = 6000;
