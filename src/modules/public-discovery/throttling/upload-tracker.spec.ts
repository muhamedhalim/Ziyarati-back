import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHmac } from 'node:crypto';

import { MarketplaceThrottlerGuard } from './marketplace-throttler.guard';
import { UploadRateLimit } from '../../../common/throttler/upload-rate-limit.guard';
import { signedInSubject } from './signed-in-tracker';

/**
 * SIA-07: upload routes reach the API from Vercel's egress addresses (they bypass the edge-token
 * proxy), so the global throttler must key them on the signed-in user, never on that shared
 * address, and never on anything a caller can choose without our signing secret.
 */

const SECRET = 'a'.repeat(48);
const PREVIOUS = 'b'.repeat(48);
const NOW = 1_900_000_000;

function sign(payload: object, secret = SECRET, alg = 'HS256'): string {
  const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString(
    'base64url',
  );
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = createHmac('sha256', secret)
    .update(`${h}.${p}`)
    .digest('base64url');
  return `${h}.${p}.${s}`;
}

const access = (sub: string, extra: object = {}) =>
  sign({ sub, type: 'access', sid: 'f1', exp: NOW + 600, ...extra });

class UploadsController {
  @UploadRateLimit()
  upload() {}
  plain() {}
}

function ctx(handler: keyof UploadsController): ExecutionContext {
  return {
    getClass: () => UploadsController,
    getHandler: () => UploadsController.prototype[handler],
  } as unknown as ExecutionContext;
}

function guard(env: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    JWT_ACCESS_SECRET: SECRET,
    ...env,
  };
  const config = {
    get: (k: string) => values[k],
    getOrThrow: (k: string) => {
      if (!values[k]) throw new Error(`missing ${k}`);
      return values[k];
    },
  };
  return new MarketplaceThrottlerGuard(
    { throttlers: [{ ttl: 60_000, limit: 300 }] } as never,
    { increment: jest.fn() } as never,
    new Reflector(),
    { authenticate: jest.fn() } as never,
    config as never,
  );
}

const req = (
  cookies: Record<string, string> = {},
  headers: Record<string, string> = {},
) =>
  ({
    ip: '76.76.21.9', // a Vercel egress address
    ips: [],
    cookies,
    headers,
    header: (n: string) => headers[n.toLowerCase()],
  }) as any;

describe('signedInSubject (SIA-07)', () => {
  const now = Math.floor(Date.now() / 1000);
  const live = (sub: string, extra: object = {}) =>
    sign({ sub, type: 'access', exp: now + 600, ...extra });

  it('returns the subject of a signed, unexpired access token', () => {
    expect(signedInSubject(live('user-1'), [SECRET])).toBe('user-1');
  });
  it('accepts a token signed with the previous secret during a rotation window', () => {
    expect(
      signedInSubject(
        sign({ sub: 'u', type: 'access', exp: now + 60 }, PREVIOUS),
        [SECRET, PREVIOUS],
      ),
    ).toBe('u');
  });
  it.each([
    [
      'forged signature',
      sign({ sub: 'u', type: 'access', exp: now + 60 }, 'c'.repeat(48)),
    ],
    ['expired', live('u', { exp: now - 1 })],
    ['refresh token', live('u', { type: 'refresh' })],
    ['no subject', live('', {})],
    [
      'alg none header',
      sign({ sub: 'u', type: 'access', exp: now + 60 }, SECRET, 'none'),
    ],
    ['garbage', 'not.a.jwt'],
    ['empty', ''],
  ])('refuses: %s', (_label, token) => {
    expect(signedInSubject(token, [SECRET])).toBeUndefined();
  });
});

describe('MarketplaceThrottlerGuard upload tracker (SIA-07)', () => {
  beforeAll(() => jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000));
  afterAll(() => jest.restoreAllMocks());

  it('keys an upload route on the signed-in user, not on the shared egress address', async () => {
    const g = guard() as any;
    const a = await g.getTracker(
      req({ access_token: access('user-a') }),
      ctx('upload'),
    );
    const b = await g.getTracker(
      req({ access_token: access('user-b') }),
      ctx('upload'),
    );
    expect(a).toBe('upl:user-a');
    expect(b).toBe('upl:user-b');
    expect(a).not.toBe(b);
  });

  it('keeps the per-address bucket for an unverifiable token (junk tokens buy no fresh buckets)', async () => {
    const g = guard() as any;
    const forged = sign(
      { sub: 'x', type: 'access', exp: NOW + 600 },
      'z'.repeat(48),
    );
    expect(
      await g.getTracker(req({ access_token: forged }), ctx('upload')),
    ).toBe('76.76.21.9');
    expect(await g.getTracker(req(), ctx('upload'))).toBe('76.76.21.9');
  });

  it('never changes the key of a non-upload route', async () => {
    const g = guard() as any;
    expect(
      await g.getTracker(req({ access_token: access('user-a') }), ctx('plain')),
    ).toBe('76.76.21.9');
  });

  it('falls back to the address when no access secret is configured', async () => {
    const g = guard({ JWT_ACCESS_SECRET: undefined }) as any;
    expect(
      await g.getTracker(
        req({ access_token: access('user-a') }),
        ctx('upload'),
      ),
    ).toBe('76.76.21.9');
  });
});
