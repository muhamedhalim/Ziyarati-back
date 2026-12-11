/* eslint-disable */
/**
 * Browser-E2E harness ONLY — a fake Meta Graph API at the network boundary.
 *
 * Loaded with `node -r ./test/browser-harness/fake-meta-graph.preload.cjs dist/src/main`
 * by the frontend's `e2e/whatsapp-signup` Playwright suite, so the REAL backend
 * (main.ts bootstrap, guards, tenant context, MetaGraphClient, encryption, DB)
 * runs unchanged and only `fetch('https://graph.facebook.com/...')` is answered
 * here. Nothing else is intercepted: every other URL goes to the real fetch.
 *
 * Scenario is encoded in the authorization code the fake browser SDK hands out
 * (`code.<scenario>.<wabaId>`), carried into the token (`fake-tok.<scenario>.<wabaId>`):
 *   ok         — valid token for this app, both scopes, WABA readable, one number
 *   expired    — Meta refuses the code exchange (OAuth code 100 / subcode 36007)
 *   tokendead  — exchange works but debug_token reports the token invalid/expired
 *   denied     — the clinic unticked a permission (messaging scope missing)
 *   foreign    — token was issued for a different Meta app (replay)
 *   noaccess   — the token cannot read the WABA (Graph code 200)
 *   shortlived — a valid token that expires 3 seconds after it is minted, so
 *                the UI's "Token expired" → Reauthorize path can be driven
 *
 * The WABA's single number is `phone-<wabaId>`, so two tenants posting the same
 * WABA id exercise the "number already held by another clinic" path.
 *
 * Every Graph call is recorded (path + method, NEVER the token) and served on
 * 127.0.0.1:$FAKE_META_CONTROL_PORT/calls for the spec to assert against;
 * POST /reset clears the log.
 *
 * Refuses to load when NODE_ENV=production: this must never sit in front of a
 * real deployment.
 */
const http = require('node:http');

if (process.env.NODE_ENV === 'production') {
  throw new Error('fake-meta-graph.preload refuses to run with NODE_ENV=production');
}

const APP_ID = process.env.META_APP_ID;
const APP_SECRET = process.env.META_APP_SECRET;
const SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'];
const calls = [];
const realFetch = globalThis.fetch;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function graphError(status, code, message, subcode) {
  return json(status, {
    error: { message, type: 'OAuthException', code, ...(subcode ? { error_subcode: subcode } : {}) },
  });
}

/** `fake-tok.<scenario>.<waba>` from a bearer header or query param. */
function parseToken(token) {
  const m = /^fake-tok\.([a-z]+)\.(.+)$/.exec(token || '');
  return m ? { scenario: m[1], wabaId: m[2] } : null;
}

function handle(method, url, headers) {
  const path = url.pathname.replace(/^\/v\d+\.\d+\//, '');
  const bearer = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  calls.push({ method, path, at: Date.now() });

  if (path === 'oauth/access_token') {
    if (url.searchParams.get('client_id') !== APP_ID || url.searchParams.get('client_secret') !== APP_SECRET) {
      return graphError(400, 1, 'Error validating client secret.');
    }
    const m = /^code\.([a-z]+)\.(.+)$/.exec(url.searchParams.get('code') || '');
    if (!m) return graphError(400, 100, 'Invalid verification code format.');
    if (m[1] === 'expired') {
      return graphError(400, 100, 'This authorization code has expired.', 36007);
    }
    return json(200, { access_token: `fake-tok.${m[1]}.${m[2]}`, token_type: 'bearer' });
  }

  if (path === 'debug_token') {
    if (url.searchParams.get('access_token') !== `${APP_ID}|${APP_SECRET}`) {
      return graphError(400, 190, 'Invalid OAuth access token.');
    }
    const t = parseToken(url.searchParams.get('input_token'));
    if (!t) return json(200, { data: { is_valid: false, scopes: [] } });
    return json(200, {
      data: {
        app_id: t.scenario === 'foreign' ? '999999999999999' : APP_ID,
        is_valid: t.scenario !== 'tokendead',
        expires_at:
          t.scenario === 'tokendead'
            ? Math.floor(Date.now() / 1000) - 60
            : t.scenario === 'shortlived'
              ? Math.floor(Date.now() / 1000) + 3
              : 0,
        scopes: t.scenario === 'denied' ? ['whatsapp_business_management'] : SCOPES,
        granular_scopes: [
          { scope: 'whatsapp_business_management', target_ids: [t.wabaId] },
          ...(t.scenario === 'denied' ? [] : [{ scope: 'whatsapp_business_messaging', target_ids: [t.wabaId] }]),
        ],
      },
    });
  }

  const t = parseToken(bearer);
  if (!t) return graphError(401, 190, 'Invalid OAuth access token.');

  const [id, edge] = path.split('?')[0].split('/');
  const wabaId = decodeURIComponent(id);
  const fields = url.searchParams.get('fields') || '';

  if (!edge && wabaId.startsWith('phone-')) {
    // Phone number node: registration / coexistence status.
    return json(200, { status: 'PENDING', platform_type: 'NOT_APPLICABLE', is_on_biz_app: false });
  }
  if (t.scenario === 'noaccess') {
    return graphError(403, 200, 'Permissions error');
  }
  if (!edge) {
    if (fields.includes('owner_business_info')) return json(200, { owner_business_info: { id: 'biz-fake' } });
    return json(200, { id: wabaId, name: 'Fake Clinic WABA', currency: 'SAR', timezone_id: '1' });
  }
  if (edge === 'phone_numbers') {
    return json(200, {
      data: [{ id: `phone-${wabaId}`, display_phone_number: '+966 50 000 0101', verified_name: 'Fake Clinic' }],
    });
  }
  if (edge === 'subscribed_apps' && method === 'POST') return json(200, { success: true });
  if (edge === 'register' && method === 'POST') return json(200, { success: true });
  if (edge === 'message_templates' && method === 'GET') return json(200, { data: [] });
  if (edge === 'smb_app_data' && method === 'POST') return json(200, { success: true });
  return graphError(400, 100, `fake-meta-graph: unhandled ${method} ${path}`);
}

globalThis.fetch = async function fakeGraphFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (url.hostname !== 'graph.facebook.com') return realFetch(input, init);
  const method = (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  return handle(method, url, headers);
};

const port = Number(process.env.FAKE_META_CONTROL_PORT || 0);
if (port) {
  http
    .createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/reset') calls.length = 0;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ calls }));
    })
    .listen(port, '127.0.0.1');
}
