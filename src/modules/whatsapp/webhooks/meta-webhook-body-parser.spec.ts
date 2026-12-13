import express from 'express';
import request from 'supertest';
import { Body, Controller, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import {
  META_WEBHOOK_EVENTS_PATH,
  metaWebhookBodyParser,
} from './meta-webhook-body-parser';

/**
 * Production 2026-12-12: 58 Meta deliveries (Coexistence backlog) were refused
 * with 413 by the global 100 KB JSON limit before reaching the webhook handler.
 * Mirrors `main.ts`: this parser on the webhook path, then the default parser.
 */
describe('metaWebhookBodyParser', () => {
  function app() {
    const a = express();
    a.use(META_WEBHOOK_EVENTS_PATH, metaWebhookBodyParser());
    a.use(express.json()); // Nest's global parser: 100 KB default
    a.post(META_WEBHOOK_EVENTS_PATH, (req, res) => {
      const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
      res.json({ entries: req.body.entry.length, rawBytes: raw?.length ?? 0 });
    });
    a.post('/api/v1/other', (_req, res) => res.json({ ok: true }));
    a.use(
      (
        err: { status?: number },
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => res.status(err.status ?? 500).json({ status: err.status }),
    );
    return a;
  }

  const bodyOf = (bytes: number) =>
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'w', pad: 'x'.repeat(bytes) }],
    });

  it('accepts a 300 KB Meta delivery and keeps the exact raw bytes for the signature', async () => {
    const body = bodyOf(300 * 1024);
    const res = await request(app())
      .post(META_WEBHOOK_EVENTS_PATH)
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(200);
    expect(res.body).toEqual({ entries: 1, rawBytes: Buffer.byteLength(body) });
  });

  it('still refuses a body over the 10 MB cap', async () => {
    await request(app())
      .post(META_WEBHOOK_EVENTS_PATH)
      .set('Content-Type', 'application/json')
      .send(bodyOf(11 * 1024 * 1024))
      .expect(413);
  });

  it('leaves every other route on the 100 KB default', async () => {
    await request(app())
      .post('/api/v1/other')
      .set('Content-Type', 'application/json')
      .send(bodyOf(300 * 1024))
      .expect(413);
  });

  /**
   * Regression (2026-12-12): body-parser's `json()` is named `jsonParser`, and
   * Nest skips its own global JSON parser when a middleware of that name is
   * already registered. Mounted bare, the webhook parser left EVERY other
   * route with an empty body (login answered `email must be an email`). This
   * goes through Nest's real parser registration, as `main.ts` does.
   */
  it('does not stop Nest from parsing JSON on every other route', async () => {
    @Controller('other')
    class EchoController {
      @Post()
      echo(@Body() body: unknown) {
        return { body };
      }
    }
    @Module({ controllers: [EchoController] })
    class EchoModule {}

    const nest = await NestFactory.create(EchoModule, {
      rawBody: true,
      logger: false,
    });
    nest.use(META_WEBHOOK_EVENTS_PATH, metaWebhookBodyParser());
    await nest.init();
    try {
      const res = await request(nest.getHttpServer())
        .post('/other')
        .send({ email: 'a@b.test' })
        .expect(201);
      expect(res.body).toEqual({ body: { email: 'a@b.test' } });
    } finally {
      await nest.close();
    }
  });
});
