import { Injectable } from '@nestjs/common';
// DataSource must be a VALUE import: Nest resolves the constructor parameter from emitted metadata.
import { DataSource } from 'typeorm';
import type {
  EntitySubscriberInterface,
  TransactionCommitEvent,
  TransactionRollbackEvent,
} from 'typeorm';

import {
  discardFinanceCacheBust,
  flushFinanceCacheBust,
  setFinanceCacheBustHandler,
} from '../finance-periods/finance-cache-bust';
import { AnalyticsCacheService } from './analytics-cache.service';

/**
 * Wires the finance cache bust (spec 018) to the real cache: registers the
 * handler the plain-function write paths schedule against, and flushes the
 * schedule after the outermost COMMIT (discarding it on ROLLBACK). Mirrors the
 * transaction-subscriber pattern of `PrincipalCacheService`.
 *
 * Lives in `analytics/` because that module owns the cache; the write paths only
 * ever import the dependency-free scheduler in `finance-periods/`.
 */
@Injectable()
export class FinanceCacheBustSubscriber implements EntitySubscriberInterface {
  constructor(
    private readonly cache: AnalyticsCacheService,
    dataSource: DataSource,
  ) {
    setFinanceCacheBustHandler((tenantId) => this.cache.bustFinance(tenantId));
    // The documented way to register a DI-built subscriber with TypeORM.
    if (Array.isArray(dataSource?.subscribers)) {
      dataSource.subscribers.push(this);
    }
  }

  // TypeORM also broadcasts these when a nested transaction (SAVEPOINT) is released or rolled
  // back. Only the outermost COMMIT/ROLLBACK ends the transaction (`isTransactionActive` turns
  // false), so only then is the schedule flushed or discarded.
  afterTransactionCommit(event: TransactionCommitEvent): void {
    if (event.queryRunner.isTransactionActive) return;
    flushFinanceCacheBust(event.queryRunner);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    if (event.queryRunner.isTransactionActive) return;
    discardFinanceCacheBust(event.queryRunner);
  }
}
