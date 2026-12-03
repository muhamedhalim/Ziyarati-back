/**
 * Clinic catalog domain events: a service or a staff member changed.
 *
 * The assistant reads services and doctors live, so nothing has to copy them.
 * The one thing that IS indexed is the owner's notes ABOUT a service or doctor,
 * rendered under the record's current name; this tells the knowledge side to
 * check whether those notes still render the same. Emitted after the write has
 * been committed. Carries ids only.
 */
export const CLINIC_CATALOG_EVENT = {
  SERVICE_CHANGED: 'clinic.service_changed',
  STAFF_CHANGED: 'clinic.staff_changed',
} as const;

export interface ClinicCatalogChangedEvent {
  tenantId: string;
  /** The service or staff profile that changed. */
  id: string;
}
