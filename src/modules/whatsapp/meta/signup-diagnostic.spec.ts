import { Logger } from '@nestjs/common';

import { GlobalValidationPipe } from '../../../common/pipes/global-validation.pipe';
import { SignupDiagnosticDto } from '../dto/signup-diagnostic.dto';
import { MetaEmbeddedSignupService } from './meta-embedded-signup.service';

/**
 * Browser-side Embedded Signup diagnostics: the DTO is the security boundary
 * (it must never admit a credential), the service turns it into one
 * structured log line.
 */
describe('Embedded Signup client diagnostics', () => {
  const ATTEMPT = '3b241101-e2bb-4255-8caf-4136c566a962';
  const pipe = new GlobalValidationPipe();
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, {
      type: 'body',
      metatype: SignupDiagnosticDto,
    }) as Promise<SignupDiagnosticDto>;

  describe('SignupDiagnosticDto', () => {
    it('accepts a Meta ERROR breadcrumb', async () => {
      await expect(
        validate({
          attemptId: ATTEMPT,
          event: 'META_SIGNUP_ERROR',
          flow: 'coexistence',
          metaErrorCode: 2593093,
          metaErrorMessage: 'This phone number is already registered.',
          metaSessionId: 'f34b51dab5e0498',
          elapsedMs: 41000,
        }),
      ).resolves.toBeInstanceOf(SignupDiagnosticDto);
    });

    it.each([
      ['code', { code: 'AQBsecretcode' }],
      ['accessToken', { accessToken: 'EAAG...' }],
      ['cookie', { cookie: 'c_user=1' }],
    ])(
      'rejects a body carrying `%s` — no credential field exists',
      async (_n, extra) => {
        await expect(
          validate({
            attemptId: ATTEMPT,
            event: 'META_LOGIN_CALLBACK',
            ...extra,
          }),
        ).rejects.toThrow();
      },
    );

    it('rejects an event outside the closed vocabulary', async () => {
      await expect(
        validate({ attemptId: ATTEMPT, event: 'ANYTHING_I_WANT' }),
      ).rejects.toThrow();
    });

    it('rejects free text in `detail` (only closed-vocabulary tokens)', async () => {
      await expect(
        validate({
          attemptId: ATTEMPT,
          event: 'META_LOGIN_CALLBACK',
          detail: 'code=AQB secret value',
        }),
      ).rejects.toThrow();
    });

    it('rejects non-numeric WABA / phone ids and a non-uuid attempt id', async () => {
      await expect(
        validate({
          attemptId: ATTEMPT,
          event: 'META_SIGNUP_FINISHED',
          wabaId: 'abc',
        }),
      ).rejects.toThrow();
      await expect(
        validate({ attemptId: 'not-a-uuid', event: 'META_LOGIN_STARTED' }),
      ).rejects.toThrow();
    });

    it('caps Meta error text', async () => {
      await expect(
        validate({
          attemptId: ATTEMPT,
          event: 'META_SIGNUP_ERROR',
          metaErrorMessage: 'x'.repeat(301),
        }),
      ).rejects.toThrow();
    });
  });

  describe('MetaEmbeddedSignupService.recordClientDiagnostic', () => {
    let service: MetaEmbeddedSignupService;
    let log: jest.SpyInstance;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      // The method only uses its own logger — no Meta, DB or queue.
      service = Object.create(
        MetaEmbeddedSignupService.prototype,
      ) as MetaEmbeddedSignupService;
      const clientLogger = new Logger('MetaEmbeddedSignupClient');
      (service as unknown as { clientLogger: Logger }).clientLogger =
        clientLogger;
      log = jest.spyOn(clientLogger, 'log').mockImplementation(() => undefined);
      warn = jest
        .spyOn(clientLogger, 'warn')
        .mockImplementation(() => undefined);
    });

    it('logs a stage with the tenant and attempt id', () => {
      service.recordClientDiagnostic('t1', {
        attemptId: ATTEMPT,
        event: 'META_SIGNUP_FINISHED',
        detail: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        wabaId: '5550001',
        phoneNumberId: '7770001',
      });
      expect(warn).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        `META_SIGNUP_FINISHED tenant=t1 attempt=${ATTEMPT} ` +
          'detail=FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING waba=5550001 phone=7770001',
      );
    });

    it('logs a Meta dialog error at warn, with code, session and scrubbed text', () => {
      service.recordClientDiagnostic('t1', {
        attemptId: ATTEMPT,
        event: 'META_SIGNUP_ERROR',
        metaErrorCode: 2593093,
        metaSessionId: 'f34b51dab5e0498',
        metaErrorMessage: 'Number +966501234567 is "already" in use',
      });
      expect(log).not.toHaveBeenCalled();
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('META_SIGNUP_ERROR tenant=t1');
      expect(line).toContain('metaCode=2593093');
      expect(line).toContain('metaSession=f34b51dab5e0498');
      // A phone number in Meta's text never reaches the log.
      expect(line).not.toContain('966501234567');
      // Quotes inside Meta's text cannot break the key="value" shape.
      expect(line.match(/"/g)).toHaveLength(2);
    });

    it('keeps Meta text on one line, so a forged report cannot fake a log entry', () => {
      service.recordClientDiagnostic('t1', {
        attemptId: ATTEMPT,
        event: 'META_SIGNUP_ERROR',
        metaErrorMessage: 'bad\nMETA_WABA_UNSUBSCRIBED tenant=x\r\u0007end',
      });
      const line = String(warn.mock.calls[0][0]);
      expect(Array.from(line).some((ch) => ch.charCodeAt(0) < 0x20)).toBe(
        false,
      );
      expect(line).toContain(
        'metaMessage="bad META_WABA_UNSUBSCRIBED tenant=x end"',
      );
    });

    it.each([
      'META_BACKEND_EXCHANGE_FAILED',
      'META_SDK_LOAD_FAILED',
      'META_SIGNUP_WABA_MISSING',
      'META_LOGIN_TIMEOUT',
    ] as const)('%s is a warning', (event) => {
      service.recordClientDiagnostic('t1', { attemptId: ATTEMPT, event });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('joins a failed /complete through its request id', () => {
      service.recordClientDiagnostic('t1', {
        attemptId: ATTEMPT,
        event: 'META_BACKEND_EXCHANGE_FAILED',
        requestId: '568554e1-61a6-443c-ad4a-fdea3191f2ab',
        errorCode: 'UNPROCESSABLE_ENTITY',
      });
      expect(String(warn.mock.calls[0][0])).toContain(
        'serverRequest=568554e1-61a6-443c-ad4a-fdea3191f2ab errorCode=UNPROCESSABLE_ENTITY',
      );
    });
  });
});
