import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppError } from '../errors/app-error';
import { ErrorCode } from '../errors/error-code';
import { BoundedLocalCounter } from '../../queue/bounded-local-counter';
import { AppRedisService } from '../../queue/app-redis.service';
import { cacheKeyPrefix } from '../../queue/queue.constants';

declare module 'ioredis' {
  interface Redis {
    uploadWindowIncr(key: string, ttlSeconds: string): Promise<number>;
  }
}

/** Defaults sized from the largest legitimate burst: a bulk import is one preview + one commit, a consult a few attachments. */
export const UPLOAD_RATE_DEFAULTS = {
  perUserPerMinute: 30,
  perTenantPerMinute: 150,
  windowSeconds: 60,
} as const;

/**
 * Per-USER (and per-clinic) throttle for upload and import routes (T-201 / F-18).
 *
 * Why it exists: the browser's upload requests bypass the Vercel proxy (a function cannot take a
 * 10 MiB body), so the API sees Vercel's egress address instead of the client's, and the per-IP
 * throttle and WAF rate rules cannot tell one clinic from another. The authenticated principal
 * is the only identity that is both present and unforgeable on these routes.
 *
 * Runs as a route guard, i.e. AFTER authentication and BEFORE the multipart interceptor, so a
 * refused request never has its body parsed or buffered.
 *
 * Limits (per minute): `UPLOAD_RATE_LIMIT_PER_USER` (default 30) and `UPLOAD_RATE_LIMIT_PER_TENANT`
 * (default 150). Setting either to `0` disables that layer. Redis is the shared counter; if it is
 * unreachable a bounded in-process counter takes over at half the limit (fail-safe, not fail-open).
 * Under NODE_ENV=test the limits are off unless a spec sets them on purpose.
 */
@Injectable()
export class UploadRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(UploadRateLimitGuard.name);
  private static readonly SCRIPT = `
    local count = redis.call('INCR', KEYS[1])
    if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
    return count
  `;
  /** Shared by every guard instance in the process. */
  private static readonly fallback = new BoundedLocalCounter({
    width: 2048,
    depth: 3,
    windowMs: UPLOAD_RATE_DEFAULTS.windowSeconds * 1000,
  });

  constructor(
    private readonly redis: AppRedisService,
    private readonly config: ConfigService,
  ) {
    this.redis.rateLimiter.defineCommand('uploadWindowIncr', {
      numberOfKeys: 1,
      lua: UploadRateLimitGuard.SCRIPT,
    });
  }

  private limit(name: string, fallback: number): number {
    const raw = this.config.get<string>(name);
    if (raw === undefined || raw === null || String(raw) === '') {
      return this.config.get<string>('NODE_ENV') === 'test' ? 0 : fallback; // off in tests unless a spec opts in
    }
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      user?: { id?: string; tenantId?: string | null };
    }>();
    const userId = req.user?.id;
    if (!userId) return true; // authentication is enforced elsewhere; nothing to key on

    const perUser = this.limit(
      'UPLOAD_RATE_LIMIT_PER_USER',
      UPLOAD_RATE_DEFAULTS.perUserPerMinute,
    );
    const perTenant = this.limit(
      'UPLOAD_RATE_LIMIT_PER_TENANT',
      UPLOAD_RATE_DEFAULTS.perTenantPerMinute,
    );
    const w = UPLOAD_RATE_DEFAULTS.windowSeconds;

    if (perUser > 0 && !(await this.admit(`user:${userId}`, perUser, w)))
      this.refuse('user');
    const tenantId = req.user?.tenantId;
    if (
      perTenant > 0 &&
      tenantId &&
      !(await this.admit(`tenant:${tenantId}`, perTenant, w))
    ) {
      this.refuse('tenant');
    }
    return true;
  }

  private async admit(
    subject: string,
    limit: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const windowIndex = Math.floor(Date.now() / (windowSeconds * 1000));
    const key = `${cacheKeyPrefix()}rl:upload:${windowIndex}:${subject}`;
    try {
      const count = await this.redis.rateLimiter.uploadWindowIncr(
        key,
        String(windowSeconds * 2),
      );
      return count <= limit;
    } catch (err) {
      this.logger.warn(
        `upload limiter fell back to local counting: ${(err as Error)?.message}`,
      );
      const local = UploadRateLimitGuard.fallback.increment(subject);
      return local <= Math.max(1, Math.ceil(limit * 0.5));
    }
  }

  private refuse(layer: 'user' | 'tenant'): never {
    this.logger.warn({ event: 'upload.rate_limited', layer });
    throw new AppError(ErrorCode.RATE_LIMITED, {
      message:
        'Too many uploads in a short time. Please wait a moment and try again.',
    });
  }
}

/**
 * Route marker read by the global throttler (SIA-07): upload routes bypass the edge proxy, so
 * their global bucket is keyed on the signed-in user instead of Vercel's shared egress address.
 */
export const UPLOAD_ROUTE_METADATA = 'zt:upload-route';

/** Put on every handler that accepts a file upload or an import. */
export const UploadRateLimit = () =>
  applyDecorators(
    SetMetadata(UPLOAD_ROUTE_METADATA, true),
    UseGuards(UploadRateLimitGuard),
  );
