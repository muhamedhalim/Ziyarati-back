import {
  Body,
  Controller,
  HttpCode,
  INestApplication,
  Module,
  Post,
  Req,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';

import { GlobalValidationPipe } from '../../../common/pipes/global-validation.pipe';
import { RegisterOwnerDto } from '../../auth/dto/register-owner.dto';
import {
  META_WEBHOOK_EVENTS_PATH,
  metaWebhookBodyParser,
} from './meta-webhook-body-parser';

/**
 * Regression 2026-12-13: `POST /api/v1/auth/register-owner` answered 400
 * VALIDATION_ERROR on every required field for a correct payload.
 *
 * body-parser's `json()` returns a function literally named `jsonParser`, and
 * Nest's ExpressAdapter skips its own global JSON parser when any router layer
 * already has a handler of that name (`isMiddlewareApplied('jsonParser')`). So
 * the path-scoped webhook parser registered in `main.ts` silently removed JSON
 * parsing from EVERY other route: `req.body` was `{}` and each required DTO
 * field failed.
 *
 * The sibling spec uses plain Express and adds `express.json()` by hand, which
 * Nest never did — so it could not see this. This one boots a real Nest app in
 * the same order as `main.ts` (create with `rawBody`, `app.use` the webhook
 * parser, global prefix, GlobalValidationPipe, then `init()`).
 */
@Controller('auth')
class ProbeAuthController {
  @Post('register-owner')
  @HttpCode(201)
  register(@Body() dto: RegisterOwnerDto) {
    return {
      email: dto.email,
      slug: dto.slug,
      cr: dto.commercialRegistrationNumber,
    };
  }
}

@Controller('whatsapp/webhooks')
class ProbeWebhookController {
  @Post('events')
  @HttpCode(200)
  events(@Req() req: { body: { entry: unknown[] }; rawBody?: Buffer }) {
    return {
      entries: req.body.entry.length,
      rawBytes: req.rawBody?.length ?? 0,
    };
  }
}

@Module({ controllers: [ProbeAuthController, ProbeWebhookController] })
class ProbeModule {}

describe('metaWebhookBodyParser inside a real Nest app (main.ts order)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, {
      rawBody: true,
      logger: false,
    });
    app.use(META_WEBHOOK_EVENTS_PATH, metaWebhookBodyParser());
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new GlobalValidationPipe());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const validOwner = {
    email: 'owner@example.com',
    password: 'Str0ng!Passw0rd#1',
    fullName: 'Dr. Test Owner',
    clinicName: 'Test Clinic',
    slug: 'test-clinic',
    commercialRegistrationNumber: '0101234567',
    locale: 'en',
  };

  const post = (body: unknown) =>
    request(app.getHttpServer())
      .post('/api/v1/auth/register-owner')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(body));

  it("keeps Nest's global JSON parser on every other route: a valid owner payload passes validation", async () => {
    const res = await post(validOwner).expect(201);
    expect(res.body).toEqual({
      email: 'owner@example.com',
      slug: 'test-clinic',
      cr: '0101234567',
    });
  });

  it('still rejects an invalid password, slug and CR number with field-specific messages', async () => {
    const res = await post({
      ...validOwner,
      password: 'short',
      slug: 'Bad Slug',
      commercialRegistrationNumber: '12345',
    }).expect(400);
    const messages = (res.body.message as string[]).join(' | ');
    expect(messages).toMatch(/password/i);
    expect(messages).toMatch(/slug must be lowercase alphanumeric with dashes/);
    expect(messages).toMatch(/commercialRegistrationNumber/);
    // Valid fields are not reported.
    expect(messages).not.toMatch(/email|fullName|clinicName/);
  });

  it('still rejects a numeric CR number that lost its leading zero, and unknown fields', async () => {
    // 0101234567 sent as a JSON number arrives as 101234567 (9 digits).
    const res = await post({
      ...validOwner,
      commercialRegistrationNumber: 101234567,
      role: 'admin',
    }).expect(400);
    const messages = (res.body.message as string[]).join(' | ');
    expect(messages).toMatch(/commercialRegistrationNumber/);
    expect(messages).toMatch(/property role should not exist/);
  });

  it('webhook route keeps its 10 MB limit and the exact raw bytes', async () => {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ pad: 'x'.repeat(300 * 1024) }],
    });
    const res = await request(app.getHttpServer())
      .post(META_WEBHOOK_EVENTS_PATH)
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(200);
    expect(res.body).toEqual({ entries: 1, rawBytes: Buffer.byteLength(body) });
  });

  it('every other route keeps the 100 KB default', async () => {
    await post({ ...validOwner, fullName: 'x'.repeat(300 * 1024) }).expect(413);
  });
});
