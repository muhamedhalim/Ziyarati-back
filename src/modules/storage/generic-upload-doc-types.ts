import { VERIFICATION_DOC_TYPES } from '../tenant/verification.constants';
import { docTypeSlug } from './storage.constants';

/**
 * The object-key segments the GENERIC gateway (`POST /uploads`, `GET /uploads/signed-url`,
 * `DELETE /uploads`) is allowed to address.
 *
 * Why an allow-list: the gateway authorises by role (owner / manager) and tenant prefix only.
 * Every other kind of object in the bucket (customer files, report exports, AI knowledge files,
 * clinic logos, invoices, ...) is owned by a module that applies its OWN permission, branch scope
 * and database record. If the generic gateway could address those keys, an owner/manager without
 * that module's permission could sign or delete them (audit finding F-43).
 *
 * The three callers the gateway exists for are:
 *  - verification documents  (the catalogue in `tenant/verification.constants.ts`)
 *  - staff avatars           (`staff-avatar`)
 *  - support-ticket attachments (`support_ticket`)
 *
 * Add a docType here only if the generic gateway is genuinely the access path for it.
 */
export const GENERIC_UPLOAD_DOC_TYPE_SLUGS: ReadonlySet<string> = new Set([
  ...VERIFICATION_DOC_TYPES.map((d) => docTypeSlug(d.value)),
  docTypeSlug('staff-avatar'),
  docTypeSlug('support_ticket'),
]);

/** True when the docType (as sent by the client) is one the generic gateway may store. */
export function isGenericUploadDocType(docType: string): boolean {
  return GENERIC_UPLOAD_DOC_TYPE_SLUGS.has(docTypeSlug(docType));
}

/**
 * True when an object key (`<tenantId>/<docTypeSlug>/<uuid>.<ext>`) lies in a segment the
 * generic gateway may address. Anything malformed is refused.
 */
export function isGenericUploadKey(key: string): boolean {
  const parts = key.split('/');
  return parts.length >= 3 && GENERIC_UPLOAD_DOC_TYPE_SLUGS.has(parts[1]);
}
