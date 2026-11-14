import { Injectable } from '@nestjs/common';

import type { DeveloperDocsBundle } from './developer-docs.types';

/**
 * Holds the developer-documentation bundle built once at boot from the SAME
 * OpenAPI document the integration controllers generate (see
 * `registerDeveloperDocs` in `config/api-docs.ts`).
 *
 * Kept in a registry rather than rebuilt per request: building the document
 * scans every route, and the result cannot change while the process runs.
 * Until `set` is called (a test app that does not run `main.ts`) the endpoint
 * fails closed with 503 instead of serving a stale or empty document.
 */
@Injectable()
export class DeveloperDocsRegistry {
  private bundle: DeveloperDocsBundle | null = null;

  set(bundle: DeveloperDocsBundle): void {
    this.bundle = bundle;
  }

  get(): DeveloperDocsBundle | null {
    return this.bundle;
  }
}
