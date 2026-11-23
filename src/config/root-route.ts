import type { NextFunction, Request, Response } from 'express';
import type { ConfigService } from '@nestjs/config';

import { advertisedApiDocs } from './api-docs';

/**
 * `GET /` on the API host.
 *
 * SIA-22: in production the root says nothing. It falls through to the normal router, which
 * answers the canonical 404 body, so the host no longer advertises "Clinic SaaS API is running"
 * (a fingerprinting aid). Liveness stays at `/api/v1/health`; nothing in the platform (ALB health
 * check, canary, deploy verification) reads `/`.
 *
 * Outside production the developer banner (with the docs paths that are really served) stays.
 */
export function rootRouteHandler(config: Pick<ConfigService, 'get'>) {
  const production = config.get<string>('NODE_ENV') === 'production';
  const advertisedDocs = advertisedApiDocs(config as ConfigService);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!production && req.method === 'GET' && req.url === '/') {
      res.status(200).json({
        status: 'ok',
        message: 'Clinic SaaS API is running',
        ...advertisedDocs,
        health: '/api/v1/health',
      });
      return;
    }
    next();
  };
}
