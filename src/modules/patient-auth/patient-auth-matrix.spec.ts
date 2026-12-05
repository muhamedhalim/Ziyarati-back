/**
 * Spec 022, task T023 — credential matrix over HTTP with the REAL global guards in their real
 * order (JwtAuthGuard → CsrfGuard), the real staff JwtStrategy and the real patient access guard:
 * staff / patient / guest credentials × staff / patient routes, plus the patient CSRF rules.
 * Only the persistence edges are stubbed (staff principal lookup, patient session liveness).
 */
import {
  Controller,
  Get,
  INestApplication,
  Module,
  Post,
  Req,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';

import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { AuthService } from '../auth/auth.service';
import { issueBoundCsrfToken } from '../auth/csrf-token.util';
import {
  PatientRoute,
  PatientSessionRoute,
} from '../auth/decorators/patient-route.decorator';
import { CsrfGuard } from '../auth/guards/csrf.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PATIENT_ACCESS_GUARD } from '../auth/guards/patient-access.token';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { ApiKeyAuthGuard } from '../platform/guards/api-key-auth.guard';
import { PatientAccessGuard } from './guards/patient-auth.guard';
import { PATIENT_COOKIE } from './patient-auth.constants';
import { PatientTokenService } from './patient-token.service';

const STAFF_ACCESS = 'staff-access-secret-0123456789abcdef0123456789';
const PATIENT_ACCESS = 'patient-access-secret-0123456789abcdef01234567';
const SID = '0b8f6b7e-1f2a-4c3d-9e8f-0a1b2c3d4e5f';
const OTHER_SID = '1c9a7c8f-2a3b-4d4e-8f90-1b2c3d4e5f60';

@Controller('probe')
class ProbeController {
  @Get('staff')
  staff(@Req() req: { user?: { id: string } }) {
    return { user: req.user?.id ?? null };
  }

  @PatientRoute()
  @Get('patient')
  patient(
    @Req() req: { user?: unknown; patient?: { id: string; sid: string } },
  ) {
    return { patient: req.patient ?? null, hasUser: req.user !== undefined };
  }

  @PatientRoute()
  @Post('patient')
  patientWrite(@Req() req: { patient?: { id: string } }) {
    return { ok: req.patient?.id };
  }

  @PatientSessionRoute()
  @Post('patient-refresh')
  refresh() {
    return { ok: true };
  }
}

const config = (overrides: Record<string, string> = {}) =>
  new ConfigService({
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: STAFF_ACCESS,
    JWT_REFRESH_SECRET: 'staff-refresh-secret-0123456789abcdef012345678',
    PATIENT_JWT_ACCESS_SECRET: PATIENT_ACCESS,
    PATIENT_JWT_REFRESH_SECRET:
      'patient-refresh-secret-0123456789abcdef0123456',
    PATIENT_OTP_ENABLED: 'true',
    ...overrides,
  });

async function boot(
  opts: { live?: boolean; flags?: Record<string, string> } = {},
) {
  const cfg = config(opts.flags);
  const sessions = {
    count: jest.fn().mockResolvedValue(opts.live === false ? 0 : 1),
  };
  @Module({
    imports: [PassportModule, JwtModule.register({})],
    controllers: [ProbeController],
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
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: CsrfGuard },
    ],
  })
  class ProbeModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [ProbeModule],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.use(cookieParser());
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  return {
    app,
    jwt: moduleRef.get(JwtService),
    tokens: moduleRef.get(PatientTokenService),
  };
}

describe('patient / staff / guest credential matrix (spec 022, T023)', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  let staffToken: string;
  let patientToken: string;

  beforeAll(async () => {
    ctx = await boot();
    staffToken = await ctx.jwt.signAsync(
      { sub: 'u1', sid: 'staff-session', type: 'access' },
      { secret: STAFF_ACCESS, algorithm: 'HS256', expiresIn: 900 },
    );
    patientToken = await ctx.tokens.signAccess('p1', SID);
  });
  afterAll(async () => ctx.app.close());

  const server = () => ctx.app.getHttpServer();
  const csrfFor = (sid: string) =>
    issueBoundCsrfToken(`${PATIENT_ACCESS}:csrf`, sid);

  describe('staff route', () => {
    it('accepts the staff cookie', async () => {
      const res = await request(server())
        .get('/probe/staff')
        .set('Cookie', `access_token=${staffToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ user: 'u1' });
    });

    it.each([
      ['a patient cookie', () => `${PATIENT_COOKIE.ACCESS}=${patientToken}`],
      [
        'a patient token placed in the staff cookie',
        () => `access_token=${patientToken}`,
      ],
      ['a guest token', () => 'guest_token=abc123'],
    ])('refuses %s (401)', async (_n, cookie) => {
      const res = await request(server())
        .get('/probe/staff')
        .set('Cookie', cookie());
      expect(res.status).toBe(401);
    });
  });

  describe('patient route', () => {
    it('accepts the patient cookie; the principal is on request.patient, request.user stays unset', async () => {
      const res = await request(server())
        .get('/probe/patient')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${patientToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        patient: { id: 'p1', sid: SID },
        hasUser: false,
      });
    });

    it.each([
      ['no credential', () => ''],
      ['a staff cookie', () => `access_token=${staffToken}`],
      [
        'a staff token placed in the patient cookie',
        () => `${PATIENT_COOKIE.ACCESS}=${staffToken}`,
      ],
      ['a guest token', () => 'guest_token=abc123'],
    ])('refuses %s (401)', async (_n, cookie) => {
      const res = await request(server())
        .get('/probe/patient')
        .set('Cookie', cookie());
      expect(res.status).toBe(401);
    });

    it('refuses a patient-shaped token signed with the STAFF secret (401)', async () => {
      const forged = await ctx.jwt.signAsync(
        { sub: 'p1', sid: SID, type: 'patient_access', aud: 'ziyarabooking' },
        { secret: STAFF_ACCESS, algorithm: 'HS256', expiresIn: 900 },
      );
      const res = await request(server())
        .get('/probe/patient')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${forged}`);
      expect(res.status).toBe(401);
    });

    it('refuses a patient token with the wrong audience or type (401)', async () => {
      for (const claims of [
        { sub: 'p1', sid: SID, type: 'patient_access', aud: 'other' },
        { sub: 'p1', sid: SID, type: 'access', aud: 'ziyarabooking' },
      ]) {
        const t = await ctx.jwt.signAsync(claims, {
          secret: PATIENT_ACCESS,
          algorithm: 'HS256',
          expiresIn: 900,
        });
        const res = await request(server())
          .get('/probe/patient')
          .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${t}`);
        expect(res.status).toBe(401);
      }
    });

    it('refuses a non-HS256 (alg=none) token (401)', async () => {
      const header = Buffer.from(
        JSON.stringify({ alg: 'none', typ: 'JWT' }),
      ).toString('base64url');
      const body = Buffer.from(
        JSON.stringify({
          sub: 'p1',
          sid: SID,
          type: 'patient_access',
          aud: 'ziyarabooking',
        }),
      ).toString('base64url');
      const res = await request(server())
        .get('/probe/patient')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${header}.${body}.`);
      expect(res.status).toBe(401);
    });
  });

  describe('patient CSRF (double-submit, bound to the session)', () => {
    const cookies = (csrf?: string) =>
      [
        `${PATIENT_COOKIE.ACCESS}=${patientToken}`,
        csrf ? `${PATIENT_COOKIE.CSRF}=${csrf}` : '',
      ]
        .filter(Boolean)
        .join('; ');

    it('a POST without the header is refused (403)', async () => {
      const res = await request(server())
        .post('/probe/patient')
        .set('Cookie', cookies(csrfFor(SID)));
      expect(res.status).toBe(403);
    });

    it('a POST with the matching bound token passes', async () => {
      const csrf = csrfFor(SID);
      const res = await request(server())
        .post('/probe/patient')
        .set('Cookie', cookies(csrf))
        .set('X-CSRF-Token', csrf);
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ ok: 'p1' });
    });

    it('a token bound to ANOTHER session is refused even when header and cookie match (403)', async () => {
      const csrf = csrfFor(OTHER_SID);
      const res = await request(server())
        .post('/probe/patient')
        .set('Cookie', cookies(csrf))
        .set('X-CSRF-Token', csrf);
      expect(res.status).toBe(403);
    });

    it('the STAFF csrf token does not satisfy a patient route (403)', async () => {
      const staffCsrf = issueBoundCsrfToken(`${STAFF_ACCESS}:csrf`, SID);
      const res = await request(server())
        .post('/probe/patient')
        .set('Cookie', `${cookies()}; csrf_token=${staffCsrf}`)
        .set('X-CSRF-Token', staffCsrf);
      expect(res.status).toBe(403);
    });

    it('the refresh route binds the token to the session named by the refresh cookie', async () => {
      const rt = `${SID}.${'a'.repeat(43)}`;
      const good = csrfFor(SID);
      const ok = await request(server())
        .post('/probe/patient-refresh')
        .set(
          'Cookie',
          `${PATIENT_COOKIE.REFRESH}=${rt}; ${PATIENT_COOKIE.CSRF}=${good}`,
        )
        .set('X-CSRF-Token', good);
      expect(ok.status).toBe(201);
      const bad = csrfFor(OTHER_SID);
      const refused = await request(server())
        .post('/probe/patient-refresh')
        .set(
          'Cookie',
          `${PATIENT_COOKIE.REFRESH}=${rt}; ${PATIENT_COOKIE.CSRF}=${bad}`,
        )
        .set('X-CSRF-Token', bad);
      expect(refused.status).toBe(403);
    });
  });

  it('a revoked session is refused with SESSION_REVOKED (401)', async () => {
    const revoked = await boot({ live: false });
    try {
      const t = await revoked.tokens.signAccess('p1', SID);
      const res = await request(revoked.app.getHttpServer())
        .get('/probe/patient')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${t}`);
      expect(res.status).toBe(401);
      expect(res.body.code ?? res.body.error?.code).toBe('SESSION_REVOKED');
    } finally {
      await revoked.app.close();
    }
  });

  it('patient routes do not exist while PATIENT_OTP_ENABLED is off (404)', async () => {
    const off = await boot({ flags: { PATIENT_OTP_ENABLED: 'false' } });
    try {
      const t = await off.tokens.signAccess('p1', SID);
      const res = await request(off.app.getHttpServer())
        .get('/probe/patient')
        .set('Cookie', `${PATIENT_COOKIE.ACCESS}=${t}`);
      expect(res.status).toBe(404);
    } finally {
      await off.app.close();
    }
  });
});
