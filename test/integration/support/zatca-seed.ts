/**
 * Seeds the e-invoicing tables (spec 021) for the row-by-row integration proofs (tenant offboarding,
 * demo data reset). Their parents are bound by COMPOSITE foreign keys, which the generic `PgFactory`
 * does not follow, and their CHECK constraints refuse its placeholders; without this chain they
 * would silently drop out of the deletion proof.
 */
import type { World } from './pg-factory';

export const ZATCA_SEEDED_TABLES = new Set([
  'zatca_connected_accounts',
  'zatca_devices',
  'zatca_documents',
  'zatca_document_events',
]);

/** One connected account → device → document → history row for the world's clinic. */
export async function seedZatcaChain(w: World): Promise<void> {
  const environment = 'simulation';
  const version = await w.make('tenant_tax_profile_versions', {
    vat_registered: false,
  });
  const account = await w.make('zatca_connected_accounts', {
    environment,
    status: 'CREATING',
  });
  const device = await w.make('zatca_devices', {
    connected_account_id: account,
    environment,
    status: 'FAILED',
  });
  const invoice = await w.make('invoices', { appointmentId: null });
  const document = await w.make('zatca_documents', {
    environment,
    source_type: 'INVOICE',
    source_id: invoice,
    invoice_id: invoice,
    profile_version_id: version,
    device_id: device,
    document_type: 'SIMPLIFIED_INVOICE',
    status: 'PENDING',
  });
  await w.make('zatca_document_events', {
    document_id: document,
    actor: 'system',
  });
}
