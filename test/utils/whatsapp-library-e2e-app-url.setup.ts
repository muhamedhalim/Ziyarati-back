/**
 * Side-effect module: pins a fixed https public app URL for the template-library e2e.
 *
 * Library entries with a link button (`__APP_URL__/appointment-action/{{1}}`) are filled from
 * `APP_URL`, and Meta (and `template-authoring.validator`) accept https links only. Production
 * always has `APP_URL` set; a bare CI runner has neither `APP_URL` nor `FRONTEND_ORIGIN`, so the
 * service falls back to `http://localhost:3000` and every such template fails validation on
 * submit — correctly. The spec must therefore supply the URL itself instead of relying on a
 * developer's `.env`.
 *
 * Import it right AFTER `whatsapp-meta-env-configured.setup` and BEFORE anything that pulls in
 * AppModule: `ConfigModule` caches `process.env` the first time `app.module.ts` is required.
 * Forced overwrite, so a real URL from a local `.env` never reaches a spec.
 */
export const LIBRARY_E2E_APP_URL = 'https://app.e2e.example.test';

process.env.APP_URL = LIBRARY_E2E_APP_URL;
