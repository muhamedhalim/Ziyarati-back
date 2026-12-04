/**
 * Releases the per-file GC observer that would otherwise keep every booted app alive.
 *
 * `MetricsService` calls prom-client's `collectDefaultMetrics()`, whose GC collector starts a
 * `perf_hooks.PerformanceObserver` and offers no way to stop it. The observer is held by Node
 * itself, outside the test file's sandbox, so its callback keeps the metrics registry alive, and
 * through the gauges' `collect` closures the DataSource and the whole application, long after
 * `app.close()`. In one `--runInBand` process that is tens of MB per suite, until the shard dies
 * with "JavaScript heap out of memory" (exit 134). Production boots once, so only the harness
 * needs this.
 */
import * as perfHooks from 'node:perf_hooks';

// A plain require: a namespace import would hand back a copy, and patching a copy releases nothing.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const perf = require('perf_hooks') as {
  PerformanceObserver: typeof perfHooks.PerformanceObserver;
};
const Original = perf.PerformanceObserver;
const started = new Set<perfHooks.PerformanceObserver>();

class TrackedPerformanceObserver extends Original {
  observe(...args: Parameters<perfHooks.PerformanceObserver['observe']>): void {
    started.add(this);
    super.observe(...args);
  }
}

perf.PerformanceObserver = TrackedPerformanceObserver;

export function releaseGcObservers(): void {
  for (const observer of started) observer.disconnect();
  started.clear();
  perf.PerformanceObserver = Original;
}

afterAll(releaseGcObservers);
