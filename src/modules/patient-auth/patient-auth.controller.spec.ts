/**
 * Spec 022, tasks T024/T026 — the REAL patient controllers over HTTP behind the REAL global
 * guards (JwtAuthGuard → CsrfGuard), the real patient access guard, the real cookie service and
 * the global ValidationPipe. Only the services behind the controllers are stubbed.
 *
 * Proves the HTTP contract (contracts/patient-auth.md): status codes, cookie names / paths /
 * flags (host-only, tokens never in a body), CSRF on refresh, logout and account writes, and the
 * staff ↔ patient credential separation on the real routes.
 */
import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';

import { AppError, ErrorCode } from '../../common/errors';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { AuthService } from '../auth/auth.service';
import { issueBoundCsrfToken } from '../auth/csrf-token.util';
import { CsrfGuard } from '../auth/guards/csrf.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PATIENT_ACCESS_GUARD } from '../auth/guards/patient-access.token';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { ApiKeyAuthGuard } from '../platform/guards/api-key-auth.guard';
import { PatientAccessGuard } from './guards/patient-auth.guard';
import { PatientController } from './patient.controller';
import { PATIENT_COOKIE } from './patient-auth.constants';
import { PatientAuthController } from './patient-auth.controller';
import { PatientAuthService } from './patient-auth.service';
import { PatientCookieService } from './patient-cookie.service';
import { PatientTokenService } from './patient-token.service';
import { PhoneChangeService } from './phone-change.service';

const STAFF_ACCESS = 'staff-access-secret-0123456789abcdef0123456789';
const PATIENT_ACCESS = 'patient-access-secret-0123456789abcdef01234567';
const SID = '0b8f6b7e-1f2a-4c3d-9e8f-0a1b2c3d4e5f';
const REFRESH = `${SID}.${'r'.repeat(43)}`;
/** Tokens carry a random nonce: issue ONE per session and send it as cookie AND header. */
const csrf = (sid = SID) => issueBoundCsrfToken(`${PATIENT_ACCESS}:csrf`, sid);
const CSRF = csrf();
const OTHER_CSRF = csrf('1c9a7c8f-2a3b-4d4e-8f90-1b2c3d4e5f60');

async function boot(flags: Record<string, string> = {}) {
  const cfg = new ConfigService({
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: STAFF_ACCESS,
    JWT_REFRESH_SECRET: 'staff-refresh-secret-0123456789abcdef012345678',
    PATIENT_JWT_ACCESS_SECRET: PATIENT_ACCESS,
    PATIENT_JWT_REFRESH_SECRET:
      'patient-refresh-secret-0123456789abcdef0123456',
    PATIENT_OTP_ENABLED: 'true',
    ...flags,
  });
  const auth = {
    requestLoginCode: jest.fn().mockResolvedValue({
      challengeId: 'c-1',
      expiresInSeconds: 300,
      resendAfterSeconds: 60,
      maskedPhone: '+9665******67',
    }),
    verifyLoginCode: jest.fn(),
    refresh: jest.fn(),
    logout: jest.fn().mockResolvedValue(undefined),
    logoutAll: jest.fn().mockResolvedValue(undefined),
    me: jest.fn().mockResolvedValue({ id: 'p1', phoneMasked: '+9665******67' }),
  };
  const phoneChange = {
    start: jest.fn().mockResolvedValue({ challengeId: 'c-old' }),
    verifyOld: jest.fn(),
    requestNew: jest.fn(),
    verifyNew: jest.fn(),
  };
  const sessions = { count: jest.fn().mockResolvedValue(1) };

  @Module({
    imports: [PassportModule, JwtModule.register({})],
    controllers: [PatientAuthController, PatientController],
    providers: [
      { provide: ConfigService, useValue: cfg },
      {
        provide: AuthService,
        useValue: {
          buildAuthenticatedUserWithTenant: async (sub: string) => ({
            principal: {
              id: sub,
              tenantId: 't1',
              roles: ['owner'],
              permissions: [],
            },
            tenant: null,
          }),
          isSessionLive: async () => true,
        },
      },
      JwtStrategy,
      { provide: ApiKeyAuthGuard, useValue: { canActivate: jest.fn() } },
      {
        provide: PatientTokenService,
        inject: [JwtService],
        useFactory: (jwt: JwtService) =>
          new PatientTokenService(jwt, cfg, {} as never, sessions as never),
      },
      PatientAccessGuard,
      { provide: PATIENT_ACCESS_GUARD, useExisting: PatientAccessGuard },
      PatientCookieService,
      { provide: PatientAuthService, useValue: auth },
      { provide: PhoneChangeService, useValue: phoneChange },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: CsrfGuard },
    ],
  })
  class TestModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [TestModule],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  return {
    app,
    auth,
    phoneChange,
    jwt: moduleRef.get(JwtService),
    tokens: moduleRef.get(PatientTokenService),
  };
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as unknown as
    | string[]
    | string
    | undefined;
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}
const cookieNamed = (res: request.Response, name: string) =>
  setCookies(res).find((c) => c.startsWith(`${name}=`));

describe('patient auth HTTP contract (spec 022, T024/T026)', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  let patientToken: string;
  let staffToken: string;
  const server = () => ctx.app.getHttpServer();

  beforeAll(async () => {
    ctx = await boot();
    patientToken = await ctx.tokens.signAccess('p1', SID);
    staffToken = await ctx.jwt.signAsync(
      { sub: 'u1', sid: 'staff-session', type: 'access' },
      { secret: STAFF_ACCESS, algorithm: 'HS256', expiresIn: 900 },
    );
  });
  afterAll(async () => ctx.app.close());
  beforeEach(() => jest.clearAllMocks());

  describe('POST /patient-auth/otp/request', () => {
    it('202 with the challenge; no cookie; no CSRF needed', async () => {
      const res = await request(server())
        .post('/patient-auth/otp/request')
        .send({ phone: '0501234567', locale: 'en' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        challengeId: 'c-1',
        expiresInSeconds: 300,
        resendAfterSeconds: 60,
        maskedPhone: '+9665******67',
      });
      expect(setCookies(res)).toEqual([]);
      expect(ctx.auth.requestLoginCode).toHaveBeenCalledWith(
        '0501234567',
        'en',
        expect.objectContaining({ client: expect.any(String) }),
      );
    });

    it.each([
      [{}],
      [{ phone: '0501234567', purpose: 'PHONE_CHANGE_OLD' }],
      [{ phone: '0501234567', locale: 'fr' }],
      [{ phone: '0501234567', extra: 1 }],
    ])('400 for an invalid body %j', async (body) => {
      const res = await request(server())
        .post('/patient-auth/otp/request')
        .send(body);
      expect(res.status).toBe(400);
      expect(ctx.auth.requestLoginCode).not.toHaveBeenCalled();
    });

    it('maps service errors to the contract statuses', async () => {
      ctx.auth.requestLoginCode.mockRejectedValueOnce(
        new AppError(ErrorCode.OTP_RATE_LIMITED, {
          publicContext: { retryAfterSeconds: 42 },
        }),
      );
      const res = await request(server())
        .post('/patient-auth/otp/request')
        .send({ phone: '0501234567' });
      expect(res.status).toBe(429);
      expect(JSON.stringify(res.body)).toContain('OTP_RATE_LIMITED');
    });
  });

  describe('POST /patient-auth/otp/verify', () => {
    it('200 sets the three host-only cookies; tokens never in the body', async () => {
      ctx.auth.verifyLoginCode.mockResolvedValueOnce({
        session: {
          accessToken: 'ACCESS.JWT.VALUE',
          refreshToken: REFRESH,
          sid: SID,
          patientId: 'p1',
        },
        body: {
          patient: {
            id: 'p1',
            fullName: null,
            isNew: true,
            phoneMasked: '+9665******67',
          },
          linkedBookings: 2,
        },
      });
      const res = await request(server())
        .post('/patient-auth/otp/verify')
        .send({ challengeId: 'c-1', code: '123456' });
      expect(res.status).toBe(200);
      expect(res.body.patient.isNew).toBe(true);
      expect(res.body.linkedBookings).toBe(2);
      expect(JSON.stringify(res.body)).not.toContain('ACCESS.JWT.VALUE');
      expect(JSON.stringify(res.body)).not.toContain(REFRESH);

      const access = cookieNamed(res, PATIENT_COOKIE.ACCESS)!;
      const refresh = cookieNamed(res, PATIENT_COOKIE.REFRESH)!;
      const hint = cookieNamed(res, PATIENT_COOKIE.CSRF)!;
      expect(access).toMatch(/Path=\/api\/v1;/);
      expect(access).toMatch(/HttpOnly/);
      expect(access).toMatch(/SameSite=Lax/);
      expect(refresh).toMatch(/Path=\/api\/v1\/patient-auth;/);
      expect(refresh).toMatch(/HttpOnly/);
      expect(refresh).toMatch(/SameSite=Strict/);
      expect(hint).toMatch(/Path=\/;/);
      expect(hint).not.toMatch(/HttpOnly/);
      for (const c of setCookies(res)) expect(c).not.toMatch(/Domain=/i);
    });

    it('400 OTP_INVALID sets no cookie', async () => {
      ctx.auth.verifyLoginCode.mockRejectedValueOnce(
        new AppError(ErrorCode.OTP_INVALID),
      );
      const res = await request(server())
        .post('/patient-auth/otp/verify')
        .send({ challengeId: 'c-1', code: '000000' });
      expect(res.status).toBe(400);
      expect(setCookies(res)).toEqual([]);
    });
  });

  describe('POST /patient-auth/refresh', () => {
    it('403 without the CSRF header', async () => {
      const res = await request(server())
        .post('/patient-auth/refresh')
        .set('Cookie', `${PATIENT_COOKIE.REFRESH}=${REFRESH}`);
      expect(res.status).toBe(403);
      expect(ctx.auth.refresh).not.toHaveBeenCalled();
    });

    it('403 with a token bound to another session', async () => {
      const res = await request(server())
        .post('/patient-auth/refresh')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.REFRESH}=${REFRESH}`,
            `${PATIENT_COOKIE.CSRF}=${OTHER_CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', OTHER_CSRF);
      expect(res.status).toBe(403);
    });

    it('200 rotates the cookies', async () => {
      ctx.auth.refresh.mockResolvedValueOnce({
        accessToken: 'NEW.ACCESS',
        refreshToken: `${SID}.${'n'.repeat(43)}`,
        sid: SID,
        patientId: 'p1',
      });
      const res = await request(server())
        .post('/patient-auth/refresh')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.REFRESH}=${REFRESH}`,
            `${PATIENT_COOKIE.CSRF}=${CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', CSRF);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ expiresInSeconds: 900 });
      expect(ctx.auth.refresh).toHaveBeenCalledWith(REFRESH, expect.anything());
      expect(cookieNamed(res, PATIENT_COOKIE.ACCESS)).toContain('NEW.ACCESS');
    });

    it('401 SESSION_REVOKED clears every patient cookie', async () => {
      ctx.auth.refresh.mockRejectedValueOnce(
        new AppError(ErrorCode.SESSION_REVOKED),
      );
      const res = await request(server())
        .post('/patient-auth/refresh')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.REFRESH}=${REFRESH}`,
            `${PATIENT_COOKIE.CSRF}=${CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', CSRF);
      expect(res.status).toBe(401);
      for (const name of Object.values(PATIENT_COOKIE)) {
        expect(cookieNamed(res, name)).toMatch(/Expires=Thu, 01 Jan 1970/);
      }
    });
  });

  describe('POST /patient-auth/logout', () => {
    it('204 and idempotent with no session at all', async () => {
      const res = await request(server()).post('/patient-auth/logout');
      expect(res.status).toBe(204);
    });

    it('403 when a session cookie is present without the CSRF header', async () => {
      const res = await request(server())
        .post('/patient-auth/logout')
        .set('Cookie', `${PATIENT_COOKIE.REFRESH}=${REFRESH}`);
      expect(res.status).toBe(403);
      expect(ctx.auth.logout).not.toHaveBeenCalled();
    });

    it('204 revokes the refresh-cookie session and clears the cookies', async () => {
      const res = await request(server())
        .post('/patient-auth/logout')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.REFRESH}=${REFRESH}`,
            `${PATIENT_COOKIE.CSRF}=${CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', CSRF);
      expect(res.status).toBe(204);
      expect(ctx.auth.logout).toHaveBeenCalledWith(REFRESH, undefined);
      expect(cookieNamed(res, PATIENT_COOKIE.CSRF)).toMatch(
        /Expires=Thu, 01 Jan 1970/,
      );
    });
  });

  describe('patient-only routes', () => {
    it('GET /patient/me: 200 for the patient cookie', async () => {
      const res = await request(server())
        .get('/patient/me')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${patientToken}`);
      expect(res.status).toBe(200);
      expect(ctx.auth.me).toHaveBeenCalledWith('p1');
    });

    it.each([
      ['no credential', ''],
      ['a staff cookie', () => `access_token=${staffToken}`],
      [
        'a staff token in the patient cookie',
        () => `${PATIENT_COOKIE.ACCESS}=${staffToken}`,
      ],
      ['a guest token', 'guest_token=abc'],
    ])('GET /patient/me: 401 for %s', async (_n, c) => {
      const cookie = typeof c === 'function' ? c() : c;
      const req = request(server()).get('/patient/me');
      const res = await (cookie ? req.set('Cookie', cookie) : req);
      expect(res.status).toBe(401);
      expect(ctx.auth.me).not.toHaveBeenCalled();
    });

    it('POST /patient-auth/logout-all: 401 for a staff cookie', async () => {
      const res = await request(server())
        .post('/patient-auth/logout-all')
        .set('Cookie', `access_token=${staffToken}`);
      expect(res.status).toBe(401);
      expect(ctx.auth.logoutAll).not.toHaveBeenCalled();
    });

    it('POST /patient/account/phone-change/start: 403 without CSRF, 202 with it', async () => {
      const denied = await request(server())
        .post('/patient/account/phone-change/start')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${patientToken}`);
      expect(denied.status).toBe(403);
      expect(ctx.phoneChange.start).not.toHaveBeenCalled();

      const ok = await request(server())
        .post('/patient/account/phone-change/start')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.ACCESS}=${patientToken}`,
            `${PATIENT_COOKIE.CSRF}=${CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', CSRF);
      expect(ok.status).toBe(202);
      expect(ctx.phoneChange.start).toHaveBeenCalledWith(
        { id: 'p1', sid: SID },
        expect.any(String),
      );
    });

    it('phone-change bodies are validated (malformed change token → 400)', async () => {
      const res = await request(server())
        .post('/patient/account/phone-change/request-new')
        .set(
          'Cookie',
          [
            `${PATIENT_COOKIE.ACCESS}=${patientToken}`,
            `${PATIENT_COOKIE.CSRF}=${CSRF}`,
          ].join('; '),
        )
        .set('X-CSRF-Token', CSRF)
        .send({ changeToken: 'short', newPhone: '0551234567' });
      expect(res.status).toBe(400);
      expect(ctx.phoneChange.requestNew).not.toHaveBeenCalled();
    });
  });

  it('PATIENT_OTP_ENABLED off: patient routes are 404', async () => {
    const off = await boot({ PATIENT_OTP_ENABLED: 'false' });
    const token = await off.tokens.signAccess('p1', SID);
    const res = await request(off.app.getHttpServer())
      .get('/patient/me')
      .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${token}`);
    expect(res.status).toBe(404);
    await off.app.close();
  });
});
