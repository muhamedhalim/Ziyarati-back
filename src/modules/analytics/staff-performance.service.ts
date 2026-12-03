import { Injectable } from '@nestjs/common';

import {
  AnalyticsAggregationService,
  StaffPerformanceRow,
} from './analytics-aggregation.service';
import { AnalyticsCacheService, CACHE_NS } from './analytics-cache.service';
import { QueryStaffPerformanceDto } from './dto/query-staff-performance.dto';

/**
 * Fleet-wide staff performance — a live, cached read (nothing persisted, no
 * `generate` step). Unlike daily/monthly reports, this data is cheap to
 * recompute on demand (bounded by a tenant's staff count). Its revenue column
 * moves with payments and refunds, so `SalesCacheListener` drops the `staff`
 * namespace on every money event (audit 2026-12-03); the TTL only bounds a
 * missed invalidation.
 */
@Injectable()
export class StaffPerformanceService {
  constructor(
    private readonly aggregation: AnalyticsAggregationService,
    private readonly cache: AnalyticsCacheService,
  ) {}

  list(
    tenantId: string,
    query: QueryStaffPerformanceDto,
  ): Promise<StaffPerformanceRow[]> {
    const suffix = `list:${query.branchId ?? '*'}:${query.from ?? '*'}:${query.to ?? '*'}`;
    return this.cache.wrap(tenantId, CACHE_NS.STAFF, suffix, () =>
      this.aggregation.computeStaffPerformance(tenantId, {
        branchId: query.branchId,
        from: query.from,
        to: query.to,
      }),
    );
  }
}
