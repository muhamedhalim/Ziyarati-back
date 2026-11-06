import { Global, Module } from '@nestjs/common';

import { MetricsService } from './metrics.service';
<<<<<<< HEAD
=======
import { DbPoolMetricsService } from './db-pool-metrics.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

/**
 * Global (M14 — see docs/CACHING_QUEUES_AUDIT.md) so `MetricsService` is
 * injectable from any module in EITHER process root without every consumer
 * needing an explicit import — same pattern as `QueueModule` (see its own
 * docstring for the precedent).
 *
 * Deliberately does NOT register `MetricsController` (the `GET /metrics`
 * HTTP route) here: the worker process (`worker.ts`) is a pure
 * `NestFactory.createApplicationContext` with no HTTP adapter — a
 * `@Controller()` registered into a context with no HTTP server never binds
 * a route, so putting it in this shared module would be silently dead code
 * on the worker side. `AppModule` registers `MetricsController` directly in
 * its own `controllers` array instead; the worker exposes its own metrics
 * via a minimal standalone `http.createServer` listener in `worker.ts`,
 * reusing this same `MetricsService`.
<<<<<<< HEAD
 */
@Global()
@Module({
  providers: [MetricsService],
=======
 *
 * `DbPoolMetricsService` (P1.3) lives here for the same reason
 * `SchemaGuardCatalogService` lives in `SchemaGuardModule`: it is
 * cross-cutting (both process roots have their own pool), so registering it
 * once, globally, is what guarantees it runs in both without either
 * needing its own wiring.
 */
@Global()
@Module({
  providers: [MetricsService, DbPoolMetricsService],
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  exports: [MetricsService],
})
export class MetricsModule {}
