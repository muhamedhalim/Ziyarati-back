import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import type { Observable } from 'rxjs';

import { PublicDiscoveryAccessService } from './public-discovery-access.service';

/**
 * On anonymous discovery / booking traffic, nudges the eligibility table to re-derive itself when it
 * is older than its TTL (SUB-18). Fire-and-forget: the request is never delayed by it and never fails
 * because of it.
 */
@Injectable()
export class PublicDiscoveryFreshnessInterceptor implements NestInterceptor {
  // Optional so a test module that mounts only the controller still resolves; in the app it is always provided.
  constructor(
    @Optional() private readonly access?: PublicDiscoveryAccessService,
  ) {}

  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    this.access?.touch();
    return next.handle();
  }
}
