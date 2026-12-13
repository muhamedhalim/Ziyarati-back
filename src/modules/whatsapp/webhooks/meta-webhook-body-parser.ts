import type { IncomingMessage } from 'node:http';
import { json, type RequestHandler } from 'express';

/**
 * The one route Meta POSTs WhatsApp webhooks to (global prefix included).
 * Must match `WhatsappWebhookController`'s `@Post('events')` under `api/v1`.
 */
export const META_WEBHOOK_EVENTS_PATH = '/api/v1/whatsapp/webhooks/events';

/**
 * Body limit for Meta's webhook deliveries ONLY.
 *
 * Production incident 2026-12-12: every other route keeps Express's 100 KB
 * default, and so did this one. Coexistence onboarding makes Meta deliver the
 * number's WhatsApp Business app backlog (`history` chunks and batched
 * changes), and those bodies exceed 100 KB: 58 deliveries were refused with 413
 * `PayloadTooLargeError` before reaching the handler, starting minutes after the
 * first Coexistence onboarding. Meta answers a non-200 by retrying the same
 * payload for up to 7 days, so a refused body is never delivered and keeps
 * costing retries.
 *
 * Bounded, not unlimited: the body is parsed before the HMAC is checked (the
 * signature needs the exact raw bytes), so the cap still bounds the work an
 * unauthenticated sender can cause. The route keeps its own per-IP throttle.
 */
export const META_WEBHOOK_BODY_LIMIT = '10mb';

/**
 * JSON parser for {@link META_WEBHOOK_EVENTS_PATH}, registered in `main.ts`
 * BEFORE Nest's global parser (which Nest only adds in `init()`): body-parser
 * marks the request as parsed, so the global 100 KB parser then skips it.
 *
 * Keeps `req.rawBody` exactly as Nest's `rawBody: true` option does — the
 * signature verifier hashes those bytes, never the parsed object.
 *
 * MUST NOT be registered under the name `jsonParser` (what body-parser's
 * `json()` returns). Nest's `registerParserMiddleware` (ExpressAdapter) skips
 * its own global JSON parser when any router layer already has a handler with
 * that name (`isMiddlewareApplied('jsonParser')`), path-scoped or not. Returned
 * bare, it (regression 2026-12-13) left every other route without a parsed JSON
 * body, so every required DTO field failed validation (e.g. login with `email
 * must be an email`, `POST /auth/register-owner`). The wrapper below carries a
 * distinct name so Nest still installs the global parser.
 */
export function metaWebhookBodyParser(): RequestHandler {
  const parse = json({
    limit: META_WEBHOOK_BODY_LIMIT,
    verify: (req: IncomingMessage & { rawBody?: Buffer }, _res, buf) => {
      if (Buffer.isBuffer(buf)) req.rawBody = buf;
    },
  });
  return function metaWebhookJsonParser(req, res, next) {
    parse(req, res, next);
  };
}
